#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Compare two benchmark runs side by side: test, unkernel seconds, qemu
# seconds and their ratio (unkernel / qemu: below 1 is unkernel faster).
#   scripts/bench-compare.sh [UNKERNEL-RESULTS QEMU-RESULTS]
# The defaults are the latest runs of bench-unkernel.sh and bench-qemu.sh.
set -eu
B=/Volumes/Optaine/fbsd-unkernel/bench
U=${1:-$B/unkernel-latest/results.txt}
Q=${2:-$B/qemu-latest/results.txt}
for f in "$U" "$Q"; do
	[ -f "$f" ] || { echo "no $f" >&2; exit 1; }
done
grep -h '^side \|^freebsd-src \|^info uname ' "$U" "$Q"
echo
# boot-* and bench lines of both, in the unkernel run's order.
awk '
	FNR == 1 { file++ }
	$1 ~ /^boot-|^bench-total$/ { key = $1; val = $2 }
	$1 == "bench" && NF == 3 { key = $2; val = $3 }
	key != "" {
		if (file == 1 && !(key in u)) order[n++] = key
		if (file == 1) u[key] = val; else q[key] = val
		key = ""
	}
	END {
		printf "%-12s %10s %10s %8s\n", "test", "unkernel", "qemu", "ratio"
		for (i = 0; i < n; i++) {
			k = order[i]
			r = "-"
			if ((k in q) && u[k] + 0 > 0 && q[k] + 0 > 0)
				r = sprintf("%.2f", u[k] / q[k])
			printf "%-12s %10s %10s %8s\n", k, u[k], \
			    (k in q) ? q[k] : "-", r
		}
	}' "$U" "$Q"
