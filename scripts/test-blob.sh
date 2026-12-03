#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Test deploy/blob/publish.ts, the deploy's upload of the desktop image,
# against the real Vercel Blob store (scripts/local.env) with a small
# random object under test/: a dry run uploads nothing, the first run
# uploads and checks the object, the second (and a dry run) finds it
# present and checks it without uploading, a file whose name is not its
# hash is refused; the object
# is then deleted (deploy/blob/del-test.ts, test/ names only).
#   scripts/test-blob.sh
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
B=$TOP/deploy/blob
[ "$B/node_modules/.package-lock.json" -nt "$B/package-lock.json" ] ||
    (cd "$B" && npm ci --ignore-scripts --no-audit --no-fund)
mkdir -p "$W"
tmp=$(mktemp -d "$W/test-blob.XXXXXX")
name=
cleanup() {
	[ -z "$name" ] || node "$B/del-test.ts" "$name" ||
	    echo "test-blob: could not delete $name" >&2
	rm -rf "$tmp"
}
trap cleanup EXIT
fail() { echo "test-blob: FAIL: $*" >&2; exit 1; }

# Not a multiple of the check's 64 KiB slices, so the last one is short.
f=$tmp/obj.bin
head -c 300001 /dev/urandom > "$f"
name=test/blobtest-$(shasum -a 256 "$f" | cut -c1-16).bin

node "$B/publish.ts" --dry-run "$f" "$name" > "$tmp/out" 2> "$tmp/err" ||
    fail "dry run: $(cat "$tmp/err")"
grep -q 'would upload' "$tmp/err" || fail "dry run did not say it would upload"
read -r url size sum < "$tmp/out"
case $url in
https://*/$name) ;;
*) fail "dry run printed no URL" ;;
esac
[ "$size" = 300001 ] && [ "$sum" = "$(shasum -a 256 "$f" | cut -d' ' -f1)" ] ||
    fail "dry run printed a wrong size or hash"

node "$B/publish.ts" "$f" "$name" > "$tmp/out" 2> "$tmp/err" ||
    fail "upload: $(cat "$tmp/err")"
grep -q 'uploading' "$tmp/err" || fail "the first run did not upload"
grep -q 'matches' "$tmp/err" || fail "the first run did not check the object"
[ "$(cat "$tmp/out")" = "$url $size $sum" ] || fail "the upload printed another URL"
echo "test-blob: uploaded and checked"

node "$B/publish.ts" "$f" "$name" > "$tmp/out" 2> "$tmp/err" ||
    fail "second run: $(cat "$tmp/err")"
grep -q 'is in the store' "$tmp/err" || fail "the second run did not find the object"
! grep -q 'uploading' "$tmp/err" || fail "the second run uploaded again"
grep -q 'matches' "$tmp/err" || fail "the second run did not check the object"
node "$B/publish.ts" --dry-run "$f" "$name" > /dev/null 2> "$tmp/err" ||
    fail "dry run of a present object: $(cat "$tmp/err")"
grep -q 'matches' "$tmp/err" || fail "a dry run did not check the present object"
echo "test-blob: present on the second run, not uploaded again"

node "$B/publish.ts" --dry-run "$f" test/blobtest-0000000000000000.bin \
    > /dev/null 2> "$tmp/err" && fail "a name that is not the file's hash was accepted"
grep -q 'does not name' "$tmp/err" || fail "wrong refusal: $(cat "$tmp/err")"

node "$B/del-test.ts" "$name" || fail "could not delete $name"
name=
echo "test-blob: PASS"
