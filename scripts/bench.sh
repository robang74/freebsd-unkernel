#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The guest side of the benchmark: run as root in a FreeBSD guest with
# the data disk on /data, using base-system tools only. It prints
#   info KEY VALUE...      what the guest runs (kernel, debugging checks)
#   bench NAME SECONDS     one line per test (wall time, time -p)
#   bench NAME FAIL        a test that failed
#   bench-done             the end
# and exits non-zero, before any test, on a kernel with debugging
# (INVARIANTS, WITNESS, ...) or with malloc options set.
# scripts/bench-unkernel.sh and scripts/bench-qemu.sh feed it to a guest.
set -u
PATH=/sbin:/bin:/usr/sbin:/usr/bin
export PATH

DATA=/data
T=$(mktemp -d /tmp/bench.XXXXXX) || exit 1
M=$T/mnt
cleanup()
{
	umount "$M" 2> /dev/null
	rm -rf "$T" "$DATA/bench.dat"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# What runs, and no debugging in it. kern.conftxt is empty unless the
# kernel has INCLUDE_CONFIG_FILE; kern.features covers the rest.
DBG='invariants|invariant_support|witness|diagnostic|ddb|kdb|gdb|ktr|kasan|kmsan|kcsan|debug_vfs_locks'
echo "info uname $(uname -v)"
echo "info conftxt-lines $(sysctl -n kern.conftxt 2> /dev/null | wc -l)"
echo "info malloc-debug $(sysctl -n vm.malloc_debug 2> /dev/null)"
echo "info malloc-conf ${MALLOC_CONF:-none} $(readlink /etc/malloc.conf)"
echo "info hz $(sysctl -n kern.hz) vm_guest $(sysctl -n kern.vm_guest)"
# debug.kdb.available names the debugger backends (ddb, gdb), which
# register no feature.
bad=$( { sysctl -n kern.conftxt 2> /dev/null; sysctl -N kern.features;
    sysctl -n debug.kdb.available 2> /dev/null; } | tr '.' ' ' |
    grep -E -i -w "$DBG")
if [ -n "$bad" ] || [ -n "${MALLOC_CONF:-}" ] || [ -L /etc/malloc.conf ]
then
	echo "info debug $(echo $bad)"
	echo "bench-fail debugging enabled"
	exit 1
fi
echo "info debug none"
echo "info mem $(sysctl -n hw.physmem)"
fs=$(mount -p | awk -v m="$DATA" '$2 == m { print $3 }')
echo "info data-fs ${fs:-none}"
if [ "$fs" != ufs ]; then
	echo "bench-fail no UFS on $DATA"
	exit 1
fi

# run NAME COMMAND: time COMMAND (sh -c, pipefail), print its line.
run()
{
	name=$1
	shift
	sync
	if /usr/bin/time -p -o "$T/time" sh -o pipefail -c "$*" \
	    > /dev/null 2> "$T/err"; then
		echo "bench $name $(awk '$1 == "real" { print $2 }' "$T/time")"
	else
		echo "bench $name FAIL"
		sed 's/^/  /' "$T/err"
	fi
}

# Inputs, made before any timing. text: deterministic numbers (jot's
# random with a seed: the same file wherever libc is the same). tree: a
# tarball of directories of small files.
jot -r 400000 1 1000000 42 > "$T/text"
body=$(jot -b 'a line of a small text file' 64)
mkdir -p "$T/tree"
d=0
while [ $d -lt 40 ]; do
	mkdir "$T/tree/d$d"
	f=0
	while [ $f -lt 50 ]; do
		printf '%s %s\n%s\n' "$d" "$f" "$body" > "$T/tree/d$d/f$f"
		f=$((f + 1))
	done
	d=$((d + 1))
done
tar -cf "$T/tree.tar" -C "$T" tree
rm -rf "$T/tree"
mkdir "$M"
mount -t tmpfs tmpfs "$M" || { echo "bench-fail tmpfs"; exit 1; }

run cpu-sha256 'sha256 -t'
run cpu-xz "xz -6 -T1 -c $T/text"
run syscall 'dd if=/dev/zero of=/dev/null bs=1 count=5000000'
# A subshell forks (a plain command would be vfork) and execs true.
run forkexec 'i=0; while [ $i -lt 2000 ]; do (/usr/bin/true); i=$((i + 1)); done'
run pipe 'dd if=/dev/zero bs=64k count=150000 | dd of=/dev/null bs=64k'
export T M
run fs-tmpfs 'i=0; while [ $i -lt 25 ]; do i=$((i + 1));
    tar -xf "$T/tree.tar" -C "$M" && rm -rf "$M/tree" || exit 1; done'
run disk-write 'dd if=/dev/zero of=/data/bench.dat bs=1m count=1500 conv=fsync'
echo bench-done
