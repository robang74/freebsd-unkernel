#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The relay on FreeBSD (PLAN.md section 3.13, parts W1b and W1c). In the
# colima container unkernel-build (Zig 0.16), from a copy of /host/wland at
# /work/wland-freebsd: wlandr and wland-fixture for x86_64-freebsd and
# aarch64-freebsd (the full build and the --link-only ReleaseSmall one),
# `zig build release` (the Linux and FreeBSD release binaries), and wland's
# unit tests for x86_64-freebsd in the variants its AGENTS.md names (zig
# build test-bin). On the FreeBSD build host (KB_HOST, as kbuild.sh; it
# needs node): the unit tests, wland's headless end-to-end test
# (tools/headless-e2e-test.ts, the fixture apps against wlandr's WebSocket
# and wland/headless) with the relay and fixture built for it, then a smoke
# run of that relay:
#   1. wlandr --version lists the dmabuf mode virtgpu (part G3);
#   2. wlandr --link unix:L dials a listener on L, and an app (nc sending
#      wl_display.get_registry) that connects to its wayland socket reaches
#      the link (more bytes);
#   3. with --link-on-demand and no listener the app is refused and the
#      relay logs `no engine on link unix:L (ConnectionRefused)`.
# tools/relay-e2e-test.ts is not run: it reads buffers through
# --buffers procfd (/proc/<pid>/fd), which FreeBSD has not.
#   scripts/test-wland-freebsd.sh   -> PASS or FAIL
#   log in /Volumes/Optaine/fbsd-unkernel/logs/test-wland-freebsd.log
set -u
TOP=$(cd "$(dirname "$0")/.." && pwd)
LOG=/Volumes/Optaine/fbsd-unkernel/logs/test-wland-freebsd.log
mkdir -p "$(dirname "$LOG")"
[ -d "$TOP/wland/server/src" ] || { echo "no $TOP/wland/server/src" >&2; exit 1; }
[ -f "$TOP/scripts/local.env" ] && . "$TOP/scripts/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
: > "$LOG"

echo "== cross builds (container)" >> "$LOG"
docker exec -i unkernel-build bash -s >> "$LOG" 2>&1 <<'SH'
set -u
d=/work/wland-freebsd
mkdir -p $d
rsync -a --delete --exclude .zig-cache --exclude zig-out \
    --exclude node_modules --exclude .git /host/wland/ $d/ ||
    { echo "rsync from /host/wland failed"; exit 1; }
cd $d || exit 1
rm -rf out
rc=0
step() { # name, zig build args...
	n=$1; shift
	echo "=== $n: zig build $*"
	zig build "$@" -p "out/$n" 2>&1 | tail -20
	r=${PIPESTATUS[0]}; echo "=== exit $r"; [ $r -eq 0 ] || rc=1
}
for t in x86_64-freebsd aarch64-freebsd; do
	step full-$t -Dtarget=$t
	step link-$t -Dtarget=$t -Dhttp=false -Dsession=false \
	    -Doptimize=ReleaseSmall
done
step release release
step test -Dtarget=x86_64-freebsd test-bin
step test-debug -Dtarget=x86_64-freebsd -Doptimize=Debug test-bin
step test-nohttp -Dtarget=x86_64-freebsd -Dhttp=false test-bin
step test-nosession -Dtarget=x86_64-freebsd -Dsession=false test-bin
ls -l out/*/bin/wlandr out/release/release/
exit $rc
SH
if [ $? -ne 0 ]; then
	echo "FAIL: cross build (see $LOG)"
	exit 1
fi

echo "== on $HOST" >> "$LOG"
w=$($SSH "$HOST" 'mktemp -d /tmp/wland-freebsd.XXXXXX') || {
	echo "FAIL: mktemp on $HOST"; exit 1; }
if ! docker exec unkernel-build tar -C /work/wland-freebsd/out -cf - \
    full-x86_64-freebsd/bin test test-debug test-nohttp test-nosession |
    $SSH "$HOST" "tar -C $w -xf -" >> "$LOG" 2>&1 ||
    ! COPYFILE_DISABLE=1 tar -C "$TOP/wland" -cf - lib test tools package.json tsconfig.json |
    $SSH "$HOST" "mkdir $w/src && tar -C $w/src -xf -" >> "$LOG" 2>&1; then
	$SSH "$HOST" "rm -rf $w"
	echo "FAIL: copy to $HOST (see $LOG)"
	exit 1
fi
$SSH "$HOST" "sh -s $w" >> "$LOG" 2>&1 <<'SH'
set -u
w=$1
# this script is sh's stdin: the block is read whole, then run with none
{
trap 'pkill -f "[w]landr.*$w" 2>/dev/null; rm -rf "$w"' EXIT
cd "$w" || exit 1
rc=0
for v in test test-debug test-nohttp test-nosession; do
	for t in core server; do
		echo "=== $v/$t"
		timeout 600 "./$v/test/$t" > "$v-$t.out" 2>&1
		r=$?
		grep -E "FAIL|panic|error:|passed|failed|skipped" "$v-$t.out" | tail -15
		echo "=== exit $r"; [ $r -eq 0 ] || rc=1
	done
done

b=$w/full-x86_64-freebsd/bin
echo "=== headless e2e"
mkdir -p "$w/src/zig-out" && ln -s "$b" "$w/src/zig-out/bin"
if ! command -v node > /dev/null; then
	echo "E2E FAIL: no node on this host"; rc=1
else
	(cd "$w/src" && timeout 900 node tools/headless-e2e-test.ts) > "$w/e2e.out" 2>&1
	r=$?
	grep -v "^  ok" "$w/e2e.out"
	echo "$(grep -c "^  ok" "$w/e2e.out") checks ok; exit $r"
	[ $r -eq 0 ] || { echo "E2E FAIL"; rc=1; }
fi

export XDG_RUNTIME_DIR=$w/run
mkdir -m 0700 "$XDG_RUNTIME_DIR"
fail() { echo "SMOKE FAIL: $*"; rc=1; }
echo "=== smoke: --version"
v=$("$b/wlandr" --version) || fail "--version exited $?"
echo "$v"
case $v in *dmabuf:virtgpu*) ;; *) fail "--version lists no dmabuf:virtgpu" ;; esac
# waits up to 5 s for a line in a file
waitfor() {
	i=0
	while ! grep -q "$1" "$2" 2>/dev/null; do
		i=$((i + 1)); [ $i -lt 50 ] || return 1
		sleep 0.1
	done
}

# the app: wl_display (1) get_registry (opcode 1, 12 bytes) new_id 2
app() {
	printf '\001\000\000\000\001\000\014\000\002\000\000\000' |
	    nc -N -w 2 -U "$XDG_RUNTIME_DIR/$1"
}

echo "=== smoke: --link unix, an app reaches the link"
nc -lU "$w/link" > "$w/link.bytes" &
ncpid=$!
sleep 0.5
"$b/wlandr" --link "unix:$w/link" --buffers copy --display wl-smoke \
    > "$w/relay1.log" 2>&1 &
rpid=$!
waitfor "wayland socket:" "$w/relay1.log" || fail "no ready line"
sleep 0.5
n1=$(wc -c < "$w/link.bytes")
app wl-smoke > "$w/app1.log" 2>&1 &
apid=$!
sleep 1
n2=$(wc -c < "$w/link.bytes")
kill $apid $rpid $ncpid 2>/dev/null; wait 2>/dev/null
cat "$w/relay1.log"
echo "link bytes: $n1 at start, $n2 after the app"
[ "$n1" -gt 0 ] || fail "the relay sent nothing on the link"
[ "$n2" -gt "$n1" ] || fail "the app's connection did not reach the link"

echo "=== smoke: --link-on-demand, no listener: the app is refused"
# the first listener's socket file is left, with no one on it
[ -S "$w/link" ] || fail "no socket file left at $w/link"
"$b/wlandr" --link "unix:$w/link" --link-on-demand --buffers copy \
    --display wl-smoke2 > "$w/relay2.log" 2>&1 &
rpid=$!
waitfor "wayland socket:" "$w/relay2.log" || fail "no ready line"
app wl-smoke2 > "$w/app2.log" 2>&1
waitfor "no engine on link unix:$w/link (ConnectionRefused)" \
    "$w/relay2.log" || fail "no refusal line"
kill $rpid 2>/dev/null; wait 2>/dev/null
cat "$w/relay2.log"
exit $rc
} < /dev/null
SH
if [ $? -ne 0 ]; then
	echo "FAIL: tests or smoke on $HOST (see $LOG)"
	exit 1
fi
echo PASS
