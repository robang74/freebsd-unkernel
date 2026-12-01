# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Shared by scripts/bench-unkernel.sh and scripts/bench-qemu.sh (sourced):
# a run directory, the script disk that carries bench.sh into the guest,
# and the console feeder that times the boot and runs it.

BENCH=/Volumes/Optaine/fbsd-unkernel/bench

# bench_init SIDE: make a fresh run directory $RUN under $BENCH, with
# the data disk $DATA (4 GiB, blank: the guest's rc.d/kwdata formats it),
# the script disk $SCRIPT and the console log $LOG.
bench_init()
{
	RUN=$BENCH/$1-$(date +%Y%m%d-%H%M%S)
	mkdir -p "$RUN"
	DATA=$RUN/data.img
	SCRIPT=$RUN/script.img
	LOG=$RUN/console.log
	RES=$RUN/results.txt
	mkfile -n 4g "$DATA"
	# bench.sh, NUL-padded to 64 KiB: the guest reads the raw disk with
	# dd and drops the padding with tr.
	[ "$(wc -c < "$TOP/scripts/bench.sh")" -lt 65536 ] ||
	    { echo "bench.sh does not fit the script disk" >&2; exit 1; }
	dd if=/dev/zero of="$SCRIPT" bs=64k count=1 2> /dev/null
	dd if="$TOP/scripts/bench.sh" of="$SCRIPT" conv=notrunc 2> /dev/null
	: > "$LOG"
	echo "run: $RUN"
}

bench_now()
{
	perl -MTime::HiRes=time -e 'printf "%.2f\n", time'
}

# bench_since T: seconds since T (a bench_now).
bench_since()
{
	awk -v a="$(bench_now)" -v b="$1" 'BEGIN { printf "%.2f\n", a - b }'
}

# bench_await PATTERN SECONDS: wait until the log has a line matching
# PATTERN; false after SECONDS or on a kernel panic.
bench_await()
{
	_i=0
	while ! grep -aq -- "$1" "$LOG"; do
		! grep -aq 'panic: ' "$LOG" || return 1
		_i=$((_i + 1))
		[ $_i -le $(($2 * 10)) ] || return 1
		sleep 0.1
	done
}

# bench_stop: stop this run's machine (the only processes whose command
# line names its data disk), when the guest does not get there.
bench_stop()
{
	echo "bench-fail $1" >> "$RES"
	pkill -f -- "$DATA" || true
}

# bench_feed T0 SCRIPTDEV EXITPAT: the guest console's input (stdout).
# Time the kernel's banner and the root prompt from T0, run bench.sh from
# the script disk SCRIPTDEV, power off and wait for EXITPAT, the line the
# machine prints when it is off.
bench_feed()
{
	bench_await 'Copyright (c) 1992-' 600 &&
	    echo "boot-banner $(bench_since "$1")" >> "$RES"
	bench_await 'root@.*:~ # ' 900 || { bench_stop "no prompt"; return; }
	echo "boot-prompt $(bench_since "$1")" >> "$RES"
	sleep 1
	printf 'dd if=%s bs=64k 2>/dev/null | tr -d %s > /tmp/bench.sh\n' \
	    "$2" "'\\000'"
	printf 'sh /tmp/bench.sh; echo bench-""exit=$?\n'
	_t=$(bench_now)
	bench_await '^bench-exit=' 3600 || { bench_stop "no bench-exit"; return; }
	echo "bench-total $(bench_since "$_t")" >> "$RES"
	printf 'shutdown -p now\n'
	bench_await "$3" 300 || bench_stop "no power off"
}

# bench_finish SIDE: copy the guest's lines into the results, drop the
# disks and, if the run completed, point $BENCH/SIDE-latest at it.
bench_finish()
{
	tr -d '\r' < "$LOG" | grep -a -E '^(info|bench) |^bench-(done|fail)' \
	    >> "$RES" || true
	rm -f "$DATA" "$SCRIPT"
	cat "$RES"
	grep -q '^bench-done' "$RES" || { echo "FAIL ($LOG)"; exit 1; }
	ln -sfn "$(basename "$RUN")" "$BENCH/$1-latest"
	echo "results: $RES"
}
