#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Unclean-stop test: boot the distro image (scripts/mkdistro.sh) with a
# blank writable data disk three times, killing the host (as closing a
# browser tab does: no shutdown, the guest's delayed writes lost) twice.
# Boot 1 dies as soon as kwdata reports its layer, at most a second or two
# after the seeding: within the syncer's delays only if that holds, so a
# kwdata that stopped fsyncing could pass on a slow host. Boot 2 must repair the data disk (fsck), keep the layer
# on it and reach root's own prompt (root's home intact, not seeded files
# whose data never reached the disk); it writes a file and fsyncs it,
# writes another without fsync, and dies LATE seconds later. Boot 3 must
# find both files' contents (the syncer's delays in the image's
# sysctl.conf are shorter than LATE) and power off.
#   scripts/test-unclean.sh       (uses the last kernel built by kbuild.sh)
# Environment: KB_NAME as for kbuild.sh/kboot.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
IMG=$W/distro/minimal.uzip
DATA=$W/test-unclean.img
FIFO=$W/test-unclean.fifo
LOG=$W/logs/test-unclean-${KB_NAME:-main}
PROMPT='root@freebsd-unkernel:~ # '
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
rm -f "$DATA" "$DATA".kwsnap "$FIFO"
dd if=/dev/zero of="$DATA" bs=1m count=256 2>/dev/null
mkfifo "$FIFO"
PID=
# A host that dies early fails the checks below, not a write to the fifo.
trap '' PIPE
trap 'rc=$?; [ -z "$PID" ] || kill -9 $PID 2>/dev/null; rm -f "$DATA" "$DATA".kwsnap "$FIFO"; exit $rc' EXIT

# Wait (at most $3 seconds) until log $1 has a line matching $2; a timeout
# is not a failure by itself (the checks at the end decide).
await() {
	i=0
	while ! grep -aq -- "$2" "$1"; do
		i=$((i + 1))
		[ $i -le $(($3 * 2)) ] || return 0
		sleep 0.5
	done
}

# Boot $1 (the log's suffix) in the background, its console input from the
# fifo (descriptor 3 here); PID is the host's (kboot.sh execs node).
start() {
	: > "$LOG-$1.log"
	"$TOP/scripts/kboot.sh" --timeout 580 --disk "$IMG:ro" --disk "$DATA" \
	    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" \
	    < "$FIFO" >> "$LOG-$1.log" 2>&1 &
	PID=$!
	exec 3> "$FIFO"
}

# Kill the host without a shutdown and close its console.
kill_host() {
	kill -9 $PID 2>/dev/null || true
	wait $PID 2>/dev/null || true
	PID=
	exec 3>&-
}

# The first boot seeds the data disk and dies right after it.
start 1
await "$LOG-1.log" 'kwdata: changes persist' 300
kill_host

# The second dies LATE seconds after the unsynced write: past the image's
# kern.filedelay, dirdelay and metadelay (3, 2, 1 s), short of the default
# ones (30, 29, 28 s).
LATE=10
start 2
await "$LOG-2.log" "$PROMPT"'\|^# \|Enter full pathname' 300
printf 'echo kept > /root/kept && fsync /root/kept /root; echo wrote-rc=$?\n' >&3 || true
await "$LOG-2.log" '^wrote-rc=' 30
printf 'echo late > /root/late; echo late-rc=$?; sleep %d; echo slept\n' $LATE >&3 || true
await "$LOG-2.log" '^slept' $((LATE + 30))
kill_host

start 3
await "$LOG-3.log" "$PROMPT"'\|^# \|Enter full pathname' 300
printf 'echo kept=$(cat /root/kept) late=$(cat /root/late); echo boot3-ok\n' >&3 || true
await "$LOG-3.log" '^boot3-ok' 30
printf 'shutdown -p now\n' >&3 || true
await "$LOG-3.log" 'kernel exited' 120
wait $PID 2>/dev/null || true
PID=
exec 3>&-

fail=0
grep -aq 'kwdata: changes persist on /dev/kwblk1' "$LOG-1.log" ||
    { echo "FAIL: boot 1: missing: kwdata: changes persist"; fail=1; }
for want in "$PROMPT" '^wrote-rc=0' '^late-rc=0' '^slept'; do
	grep -aq -- "$want" "$LOG-2.log" ||
	    { echo "FAIL: boot 2: missing: $want"; fail=1; }
done
for n in 2 3; do
	grep -aq 'kwblk1: FILE SYSTEM CLEAN' "$LOG-$n.log" &&
	    { echo "FAIL: boot $n: the data disk was clean"; fail=1; }
	for want in 'files, .* used, .* free' \
	    'kwdata: changes persist on /dev/kwblk1'; do
		grep -aq -- "$want" "$LOG-$n.log" ||
		    { echo "FAIL: boot $n: missing: $want"; fail=1; }
	done
done
for want in "${PROMPT}echo kept=" '^kept=kept late=late' \
    'All buffers synced' 'kernel exited: .*(code 0)'; do
	if ! grep -aq -- "$want" "$LOG-3.log"; then
		echo "FAIL: boot 3: missing: $want"
		fail=1
	fi
done
for f in "$LOG-1.log" "$LOG-2.log" "$LOG-3.log"; do
	if grep -aq -e 'panic:' -e 'wasm trap' -e 'failed to start' \
	    -e 'Enter full pathname' "$f"; then
		echo "FAIL: errors in $f:"
		grep -a -e 'panic:' -e 'wasm trap' -e 'failed to start' \
		    -e 'Enter full pathname' "$f" | sort | uniq -c | head
		fail=1
	fi
done
[ $fail = 0 ] && echo "PASS ($LOG-3.log)" ||
    echo "logs: $LOG-1.log $LOG-2.log $LOG-3.log"
exit $fail
