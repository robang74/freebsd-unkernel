#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Test deploy/blob/publish.ts, the deploy's upload of the desktop image,
# against the real Vercel Blob store (scripts/local.env, and its token in
# ~/.config/freebsd-unkernel/blob-token) with a small
# random file under test/, published as one object and as parts (as the
# deploy publishes the desktop image, in parts of 128 KiB here): a dry run
# uploads nothing, the first run uploads and checks each object, the
# second (and a dry run) finds them present and checks them without
# uploading, a file whose name is not its hash is refused; the objects
# are then deleted (deploy/blob/del-test.ts, test/ names only).
#   scripts/test-blob.sh
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
B=$TOP/deploy/blob
[ "$B/node_modules/.package-lock.json" -nt "$B/package-lock.json" ] ||
    (cd "$B" && npm ci --ignore-scripts --no-audit --no-fund)
mkdir -p "$W"
tmp=$(mktemp -d "$W/test-blob.XXXXXX")
# The objects to delete at the end.
names=
cleanup() {
	for n in $names; do
		node "$B/del-test.ts" "$n" || echo "test-blob: could not delete $n" >&2
	done
	rm -rf "$tmp"
}
trap cleanup EXIT
fail() { echo "test-blob: FAIL: $*" >&2; exit 1; }

# The token file: one that group or others can read is refused (a fake token
# in a temp file, named by BLOB_TOKEN_FILE), a mode 0600 one is read.
tokcheck() {
	BLOB_TOKEN_FILE=$1 node --input-type=module -e \
	    'const { store } = await import(process.argv[1]); store().token();' \
	    "$B/env.ts" > /dev/null 2> "$tmp/err"
}
base=$(node --input-type=module -e \
    'const { store } = await import(process.argv[1]); console.log(store().base);' \
    "$B/env.ts") || fail "no Blob store in scripts/local.env"
id=${base#https://}; id=${id%%.*}
printf 'vercel_blob_rw_%s_fakesecret\n' "$id" > "$tmp/tok"
chmod 644 "$tmp/tok"
tokcheck "$tmp/tok" && fail "a token file readable by others was accepted"
grep -q 'accessible by' "$tmp/err" || fail "wrong refusal: $(cat "$tmp/err")"
chmod 640 "$tmp/tok"
tokcheck "$tmp/tok" && fail "a token file readable by the group was accepted"
grep -q 'accessible by' "$tmp/err" || fail "wrong refusal: $(cat "$tmp/err")"
chmod 600 "$tmp/tok"
tokcheck "$tmp/tok" || fail "a mode 0600 token file was refused: $(cat "$tmp/err")"
printf 'vercel_blob_rw_otherstore_fakesecret\n' > "$tmp/tok"
tokcheck "$tmp/tok" && fail "another store's token was accepted"
grep -q "not a token of" "$tmp/err" || fail "wrong refusal: $(cat "$tmp/err")"
chmod 600 "$tmp/tok"
ln -s tok "$tmp/link"
tokcheck "$tmp/link" && fail "a symlink as the token file was accepted"
# A token left in the env file is refused, not ignored. (The owner check
# needs a second user to test.)
cp "$TOP/scripts/local.env" "$tmp/env"
echo "BLOB_READ_WRITE_TOKEN=vercel_blob_rw_${id}_fakesecret" >> "$tmp/env"
BLOB_ENV_FILE=$tmp/env BLOB_TOKEN_FILE=$tmp/tok node --input-type=module -e \
    'const { store } = await import(process.argv[1]); store();' \
    "$B/env.ts" > /dev/null 2> "$tmp/err" && fail "a token in the env file was accepted"
grep -q 'Blob token is in' "$tmp/err" || fail "wrong refusal: $(cat "$tmp/err")"
echo "test-blob: token file checked"

# Not a multiple of the check's 64 KiB slices, so the last one is short;
# nor of the part size, so the last part is short.
f=$tmp/obj.bin
head -c 300001 /dev/urandom > "$f"
sum=$(shasum -a 256 "$f" | cut -d' ' -f1)
stem=test/blobtest-$(echo "$sum" | cut -c1-16)

# publish [--part-size N] NAME OBJECTS...: dry run, upload, a second run
# and a dry run of the present objects; OBJECTS are the names it must print.
publish() {
	ps=
	[ "$1" != --part-size ] || { ps="$1 $2"; shift 2; }
	pname=$1
	shift
	names="$names $*"
	node "$B/publish.ts" --dry-run $ps "$f" "$pname" > "$tmp/out" 2> "$tmp/err" ||
	    fail "dry run: $(cat "$tmp/err")"
	[ "$(grep -c 'would upload' "$tmp/err")" = $# ] || fail "dry run did not say it would upload $*"
	read -r size osum < "$tmp/out"
	[ "$size" = 300001 ] && [ "$osum" = "$sum" ] || fail "dry run printed a wrong size or hash"
	tail -n +2 "$tmp/out" > "$tmp/objs"
	[ "$(awk '{ n += $2 } END { print n }' "$tmp/objs")" = 300001 ] || fail "the objects do not add up to the file"
	k=0
	for o in "$@"; do
		k=$((k + 1))
		case $(sed -n "${k}p" "$tmp/objs") in
		"https://"*"/$o "*) ;;
		*) fail "dry run printed no URL for $o" ;;
		esac
	done
	[ "$(wc -l < "$tmp/objs" | tr -d ' ')" = $# ] || fail "dry run printed other objects than $*"
	cp "$tmp/out" "$tmp/dry"

	node "$B/publish.ts" $ps "$f" "$pname" > "$tmp/out" 2> "$tmp/err" ||
	    fail "upload: $(cat "$tmp/err")"
	[ "$(grep -c 'uploading' "$tmp/err")" = $# ] || fail "the first run did not upload $*"
	[ "$(grep -c 'matches' "$tmp/err")" = $# ] || fail "the first run did not check $*"
	cmp -s "$tmp/out" "$tmp/dry" || fail "the upload printed other URLs"
	echo "test-blob: $pname${ps:+ ($ps)}: uploaded and checked"

	node "$B/publish.ts" $ps "$f" "$pname" > "$tmp/out" 2> "$tmp/err" ||
	    fail "second run: $(cat "$tmp/err")"
	[ "$(grep -c 'is in the store' "$tmp/err")" = $# ] || fail "the second run did not find $* (or uploaded again)"
	[ "$(grep -c 'matches' "$tmp/err")" = $# ] || fail "the second run did not check $*"
	cmp -s "$tmp/out" "$tmp/dry" || fail "the second run printed other URLs"
	# A dry run cannot tell a new object from one that the edge it asks has
	# not learned of yet (a few seconds after the upload): ask until it has.
	i=0
	until node "$B/publish.ts" --dry-run $ps "$f" "$pname" > /dev/null 2> "$tmp/err" &&
	    [ "$(grep -c 'matches' "$tmp/err")" = $# ]; do
		i=$((i + 1))
		[ $i -lt 30 ] || fail "a dry run did not check the present objects: $(cat "$tmp/err")"
		sleep 2
	done
	echo "test-blob: $pname${ps:+ ($ps)}: present on the second run, not uploaded again"
}

publish "$stem.bin" "$stem.bin"
publish --part-size 131072 "$stem.bin" "$stem-131072-0.part" "$stem-131072-1.part" "$stem-131072-2.part"

node "$B/publish.ts" --dry-run "$f" test/blobtest-0000000000000000.bin \
    > /dev/null 2> "$tmp/err" && fail "a name that is not the file's hash was accepted"
grep -q 'does not name' "$tmp/err" || fail "wrong refusal: $(cat "$tmp/err")"
node "$B/publish.ts" --dry-run --part-size 0 "$f" "$stem.bin" \
    > /dev/null 2> "$tmp/err" && fail "a part size of 0 was accepted"
grep -q 'bad part size' "$tmp/err" || fail "wrong refusal: $(cat "$tmp/err")"

for n in $names; do
	node "$B/del-test.ts" "$n" || fail "could not delete $n"
done
names=
echo "test-blob: PASS"
