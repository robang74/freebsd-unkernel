#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Full park cycles (PLAN.md section 3.12, part 3), for
# scripts/test-park-kernel.sh:
#   parkkernel.sh CYCLES
# With machdep.park.kernel set, run CYCLES cycles while dd writes to the
# data disk (/data) without pause: every cycle must park the user threads
# and the kernel threads and reach the consistent point. Prints
# "parkkernel: <result>" lines, ending with PASS or FAIL.
n=$1
sysctl machdep.park.kernel=1 > /dev/null 2>&1 ||
	{ echo "parkkernel: FAIL: no machdep.park.kernel"; exit 1; }
(while :; do
	dd if=/dev/zero of=/data/parkkernel bs=64k count=256 2> /dev/null
done) &
dd=$!
trap 'kill $dd 2> /dev/null; rm -f /data/parkkernel' EXIT
points0=$(sysctl -n machdep.park.points)
i=0
while [ $i -lt "$n" ]; do
	done0=$(sysctl -n machdep.park.done)
	sysctl -q machdep.park.request=1 > /dev/null
	while [ "$(sysctl -n machdep.park.done)" = "$done0" ]; do
		sleep 0.01
	done
	if [ "$(sysctl -n machdep.park.result)" != 0 ]; then
		echo "parkkernel: FAIL: cycle $i:" \
		    "$(sysctl -n machdep.park.blocker) did not park"
		exit 1
	fi
	i=$((i + 1))
done
points=$(($(sysctl -n machdep.park.points) - points0))
if [ "$points" -ne "$n" ]; then
	echo "parkkernel: FAIL: $points of $n cycles reached the point"
	exit 1
fi
echo "parkkernel: $n cycles reached the point," \
    "$(sysctl -n machdep.park.kthreads) kernel threads in the last ok"
echo "parkkernel: PASS"
