#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Instant boot (PLAN.md section 3.12, part 7).
#   - Node (tests/instant-host.ts): scripts/mkinstant.ts makes the artifact
#     with instanttest's arc4random server running in it; two restores on
#     new copies of the data disk template, each after kwfirstrun, have
#     different hostuuids, hostids, kern.arandom, TCP ISN secrets and libc
#     arc4random draws in the server that was in the snapshot, and no
#     kwfirstrun marker; a restore without adoptDisks is refused; a copy
#     restored without kwfirstrun boots cold with its own hostuuid and
#     hostid (rc.d/kwfirstrun).
#   - Must fail: mkinstant refuses a machine with an ssh host key.
#   - Browser (tests/instant-browser.mjs, PW: playwright-core's directory):
#     the page serves the artifact (FBSD_INSTANT) and a fresh profile
#     starts from it, with its data disk made from the template and GPU
#     acceleration on (the default); a saved session resumes instead; the
#     GL renderer is fetched only at the first GL use (kwgputest hold, put
#     in the artifact), and a context runs on it; other settings (2 GiB,
#     GPU acceleration off), and an artifact whose SHA-256 does not match,
#     boot cold.
#   scripts/test-instant.sh        (KB_NOBUILD=1: the last kernel kboot.sh fetched;
#                                   SKIP_BROWSER=1: Node only)
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-instant-$NAME.log
D=$W/test-instant-$NAME
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5292}
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }

if [ -z "${KB_NOBUILD:-}" ]; then
	"$TOP/scripts/kbuild.sh" kernel.full ||
	    { echo "FAIL: build (log in $W/logs/kbuild-$NAME.log)"; exit 1; }
	KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
fi
"$TOP/scripts/mktests.sh" > /dev/null
K=$W/kernel-$NAME.wasm
rm -rf "$D"
mkdir -p "$D"
: > "$LOG"
fail=0

# Must fail: a machine with an ssh host key makes no artifact.
if node "$TOP/scripts/mkinstant.ts" "$K" "$IMG" "$D/keys" --before \
    'mkdir -p /etc/ssh && touch /etc/ssh/ssh_host_ed25519_key' \
    >> "$LOG" 2>&1; then
	echo "FAIL: mkinstant made an artifact with an ssh host key"
	fail=1
elif ! grep -aq 'must not be shared: /etc/ssh/ssh_host_ed25519_key' "$LOG" ||
    ls "$D/keys"/instant* > /dev/null 2>&1; then
	echo "FAIL: mkinstant failed, but not for the key"
	fail=1
else
	echo "ssh host key refused ok" >> "$LOG"
fi

node "$TOP/scripts/mkinstant.ts" "$K" "$IMG" "$D/art" \
    --put /tmp/instanttest="$W/tests/instanttest" \
    --put /tmp/restoretest="$W/tests/restoretest" \
    --put /tmp/kwgputest="$W/tests/kwgputest" \
    --before '/tmp/instanttest isn 41000' \
    --before '/usr/sbin/daemon -p /tmp/rand.pid /tmp/instanttest rand /tmp/rand.out' \
    --before 'sleep 1; kill -USR1 $(cat /tmp/rand.pid); sleep 1; test -s /tmp/rand.out' \
    >> "$LOG" 2>&1 || { echo "FAIL: mkinstant"; fail=1; }
if [ $fail -eq 0 ]; then
	timeout 1200 node "$TOP/tests/instant-host.ts" "$K" "$IMG" "$D/art" \
	    >> "$LOG" 2>&1 || { echo "FAIL: instant-host exit status $?"; fail=1; }
fi

if [ -z "${SKIP_BROWSER:-}" ] && [ $fail -eq 0 ]; then
	[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
	FBSD_KERNEL=$K FBSD_INSTANT=$D/art "$TOP/scripts/web.sh" --port "$PORT" \
	    --strictPort > "$W/logs/test-instant-web.log" 2>&1 &
	WEB=$!
	trap 'kill $WEB 2>/dev/null || true; pkill -P $WEB 2>/dev/null || true' EXIT INT TERM
	i=0
	until curl -sf "http://localhost:$PORT/" > /dev/null; do
		i=$((i + 1))
		[ $i -lt 60 ] || { echo "FAIL: the page server did not start" >&2; exit 1; }
		sleep 1
	done
	PW=$PW timeout 1200 node "$TOP/tests/instant-browser.mjs" \
	    "http://localhost:$PORT/" "$W/shots/instant" >> "$LOG" 2>&1 || true
fi

for want in 'ssh host key refused ok' 'mkinstant: PASS' \
    'plain restore refused ok' 'hostuuid differs ok' 'hostid differs ok' \
    '/etc/hostid saved ok' 'kern.arandom differs ok' \
    'TCP ISN secret differs ok' 'libc arc4random differs ok' \
    'kwfirstrun removed the marker ok' 'template marker ok' \
    'interrupted restore: new hostuuid ok' \
    'interrupted restore: new hostid ok' \
    'interrupted restore: marker removed ok' 'instant-test: PASS'; do
	if ! grep -aqF -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if [ -z "${SKIP_BROWSER:-}" ]; then
	for want in 'instant start (' 'template disk ok' 'instant shell ok' \
	    'GPU acceleration on by default ok' 'saved session resumes ok' \
	    'renderer not fetched before GL use ok' 'renderer fetched at GL use ok' \
	    'GL on the restored snapshot ok' 'other settings boot cold ok' \
	    'GPU acceleration off boot cold ok' \
	    'wrong SHA-256 boots cold ok' 'instant-browser: PASS'; do
		if ! grep -aqF -- "$want" "$LOG"; then
			echo "FAIL: missing: $want"
			fail=1
		fi
	done
fi
grep -a '^mkinstant: \(prompt\|snapshot\|template\|artifact\)\|^instant-test: restore [0-9]: kwfirstrun\|^instant start (\|^cold boot (' "$LOG" || true
if [ $fail -ne 0 ]; then
	grep -a 'FAIL' "$LOG" | head -12
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
