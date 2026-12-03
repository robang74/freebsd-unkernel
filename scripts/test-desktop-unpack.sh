#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Unit test of the build host's extraction of the desktop build guest's
# stream (scripts/desktop-unpack.sh, PLAN.md section 3.15), on the build
# host as root, as mkdesktop.sh runs it. Python's tarfile crafts streams
# that try to reach a canary file outside the extraction directory (an
# absolute name, `..', a file through a symlink, hard links to the canary
# directly and through a symlink, an mtree spec naming it), or put
# something outside the baked set (a symlink for an account file, a file
# in usr/bin, kw-image, the database's WAL, a device node, a hard link to
# a base file, an entry for the directory itself or usr/lib), or replace a
# directory or symlink at the same name. Passes if the
# well-formed stream unpacks, every other one is refused (or, for the mtree
# spec and the hard link to a symlink, unpacks without reaching the canary:
# link(2) links the symlink itself), and the canary keeps its content,
# mode, owner and mtime, its single link and its directory.
#   scripts/test-desktop-unpack.sh
# Environment: KB_HOST, KB_SSH_KEY as for kbuild.sh (scripts/local.env).
# Log: /Volumes/Optaine/fbsd-unkernel/logs/test-desktop-unpack.log.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$TOP/scripts/local.env" ] && . "$TOP/scripts/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
LOG=/Volumes/Optaine/fbsd-unkernel/logs/test-desktop-unpack.log
mkdir -p "$(dirname "$LOG")"
{ cat "$TOP/scripts/desktop-unpack.sh"; cat <<'EOT'
set -eu
T=$(mktemp -d "$HOME/fbsd-unkernel/world/unpack-test.XXXXXX")
trap 'sudo rm -rf "$T"' EXIT
C=$T/canary
mkdir "$C" "$T/tars"
echo canary > "$C/canary"
chmod 600 "$C/canary"
chmod 700 "$C"
meta=$(stat -f '%Lp %u %g %m' "$C" "$C/canary")
python3 -I - "$C" "$T/tars" <<'EOP'
import io, sys, tarfile
C, out = sys.argv[1], sys.argv[2]

def entry(name, kind=tarfile.REGTYPE, data=b"x\n", link="", mode=0o644,
        uid=0):
    ti = tarfile.TarInfo(name)
    ti.type, ti.linkname, ti.mode, ti.uid = kind, link, mode, uid
    if kind == tarfile.REGTYPE:
        ti.size = len(data)
        return ti, io.BytesIO(data)
    return ti, None

def good():
    return [
        entry("usr/local", tarfile.DIRTYPE, mode=0o755),
        entry("usr/local/sbin", tarfile.DIRTYPE, mode=0o755),
        entry("usr/local/sbin/pkg", mode=0o755),
        entry("usr/local/lib", tarfile.DIRTYPE, mode=0o755),
        entry("usr/local/lib/l", tarfile.SYMTYPE, link="/etc/passwd"),
        entry("usr/local/sbin/pkg-static", tarfile.LNKTYPE,
            link="usr/local/sbin/pkg"),
        entry("var/db/pkg", tarfile.DIRTYPE, mode=0o755),
        entry("var/db/pkg/local.sqlite"),
        entry("var/run/dbus", tarfile.DIRTYPE, mode=0o755),
        entry("etc/passwd"),
        entry("usr/lib/kw-packages", data=b"pkg-2.0\n"),
    ]

bad = {
    "absolute": [entry(C + "/abs")],
    "dotdot": [entry("../dotdot")],
    "through-symlink": [entry("usr/local/d", tarfile.SYMTYPE, link=C),
        entry("usr/local/d/through")],
    "hardlink-absolute": [entry("usr/local/ha", tarfile.LNKTYPE,
        link=C + "/canary")],
    "hardlink-dotdot": [entry("usr/local/hd", tarfile.LNKTYPE,
        link="../canary/canary")],
    "hardlink-via-symlink": [
        entry("usr/local/ls", tarfile.SYMTYPE, link=C + "/canary"),
        entry("usr/local/hs", tarfile.LNKTYPE, link="usr/local/ls")],
    "account-symlink": [entry("etc/master.passwd", tarfile.SYMTYPE,
        link=C + "/canary")],
    "outside": [entry("usr/bin/evil")],
    "kw-image": [entry("usr/lib/kw-image")],
    "wal": [entry("var/db/pkg/local.sqlite-wal")],
    "repos": [entry("var/db/pkg/repos", tarfile.DIRTYPE, mode=0o755)],
    "device": [entry("usr/local/mem", tarfile.CHRTYPE)],
    "fifo": [entry("usr/local/fifo", tarfile.FIFOTYPE)],
    "var-file": [entry("var/run/evil")],
    "hardlink-base": [entry("usr/local/hb", tarfile.LNKTYPE,
        link="usr/bin/su")],
    "dir-then-symlink": [
        entry("usr/local/dd", tarfile.DIRTYPE, mode=0o777),
        entry("usr/local/dd", tarfile.SYMTYPE, link=C),
        entry("usr/local/dd/x")],
    "symlink-then-file": [
        entry("usr/local/sf", tarfile.SYMTYPE, link=C + "/canary"),
        entry("usr/local/sf", data=b"overwritten\n"),
        entry("usr/local/sf2", tarfile.SYMTYPE, link=C + "/canary"),
        entry("usr/bin/evil")],
}
bad_first = {
    "dot": [entry(".", tarfile.DIRTYPE, mode=0o777, uid=65534)],
    "usr-lib-mode": [entry("usr/lib", tarfile.DIRTYPE, mode=0o777)],
}

def write(name, entries):
    with tarfile.open(out + "/" + name + ".tar", "w",
            format=tarfile.PAX_FORMAT) as t:
        for ti, f in entries:
            t.addfile(ti, f)

write("good", good())
for name, extra in bad.items():
    write("bad-" + name, good() + extra)
for name, extra in bad_first.items():
    write("bad-" + name, extra + good())
with open(out + "/bad-mtree.tar", "w") as f:
    f.write("#mtree\n"
        "usr/local/sbin/pkg type=file mode=0755\n"
        "usr/lib/kw-packages type=file mode=0644\n"
        "var/db/pkg/local.sqlite type=file mode=0644\n"
        "usr/local/leak type=file mode=0644 contents=" + C + "/canary\n")
EOP

fail=0
canary_ok()
{
	[ "$(cat "$C/canary")" = canary ] &&
	    [ "$(stat -f '%Lp %u %g %m' "$C" "$C/canary")" = "$meta" ] &&
	    [ "$(stat -f %l "$C/canary")" = 1 ] &&
	    [ "$(ls -A "$C")" = canary ] &&
	    [ -z "$(ls -A "$T" | grep -v -e '^canary$' -e '^tars$' -e '^stage$' -e '^out$')" ]
}
for t in "$T"/tars/*.tar; do
	n=$(basename "$t" .tar)
	S=$T/stage
	sudo rm -rf "$S"
	sudo mkdir -m 700 "$S"
	if desktop_unpack "$t" "$S" > "$T/out" 2>&1; then rc=0; else rc=1; fi
	sed "s/^/$n: /" "$T/out"
	leak=$(sudo grep -rl -D skip canary "$S" 2>/dev/null || true)
	case $n:$rc in
	good:0|bad-*:1) r=ok;;
	bad-mtree:0|bad-hardlink-via-symlink:0) r=ok;;
	*) r="unexpected rc $rc";;
	esac
	[ -z "$leak" ] || r="canary content in $leak"
	canary_ok || r="canary touched"
	echo "case $n: $r"
	[ "$r" = ok ] || fail=1
done
[ $fail -eq 0 ] && echo unpack-test-ok
EOT
} | $SSH "$HOST" sh -s > "$LOG" 2>&1 || true
grep -e '^case ' "$LOG" || true
if grep -q '^unpack-test-ok' "$LOG"; then
	echo "PASS ($LOG)"
else
	echo "FAIL ($LOG)"
	exit 1
fi
