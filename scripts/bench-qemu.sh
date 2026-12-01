#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The qemu side of the benchmark: the same FreeBSD (the arm64 build of
# UNKERNEL's options, the same world and distro image; scripts/
# mkbench-qemu.sh) on qemu-system-aarch64 with TCG, one CPU and 1 GiB,
# with a blank data disk on /data and a disk carrying scripts/bench.sh,
# run on the serial console; records the boot time and the results.
#   scripts/bench-qemu.sh
#     -> /Volumes/Optaine/fbsd-unkernel/bench/qemu-<date>/results.txt
#        (and qemu-latest); scripts/bench-compare.sh compares.
# BENCH_QEMU_CPU is the -cpu model (default max,pauth=off: kwemu has no
# pointer authentication, so its PACIASP and AUTIASP are NOP hints, and
# the kernel and world are built with branch protection).
# Not a test: nothing here passes or fails on speed.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
. "$TOP/scripts/bench-lib.sh"
CPU=${BENCH_QEMU_CPU:-max,pauth=off}
Q=$BENCH/qemu
command -v qemu-system-aarch64 > /dev/null || brew install qemu
FW=$(brew --prefix qemu)/share/qemu/edk2-aarch64-code.fd
[ -f "$FW" ] || { echo "no $FW" >&2; exit 1; }
[ -f "$Q/boot.img" ] && [ -f "$Q/root.uzip" ] || "$TOP/scripts/mkbench-qemu.sh"
bench_init qemu
{
	echo "side qemu $(qemu-system-aarch64 --version | head -1) -cpu $CPU"
	cat "$Q/BUILD"
} > "$RES"

# vtbd0 boot, vtbd1 root, vtbd2 data, vtbd3 bench.sh: the order of the
# virtio-blk devices on the command line.
disk()
{
	echo "-drive if=none,id=$1,format=raw,file=$2 -device virtio-blk-pci,drive=$1"
}
T0=$(bench_now)
bench_feed "$T0" /dev/vtbd3 'Uptime:' |
    timeout 4000 qemu-system-aarch64 -M virt -accel tcg -cpu "$CPU" \
    -smp 1 -m 1024 -bios "$FW" -no-reboot -display none -monitor none \
    -serial stdio -nic none -device virtio-rng-pci \
    $(disk d0 "$Q/boot.img,readonly=on") \
    $(disk d1 "$Q/root.uzip,readonly=on") \
    $(disk d2 "$DATA") $(disk d3 "$SCRIPT,readonly=on") \
    >> "$LOG" 2>&1 || true
bench_finish qemu
