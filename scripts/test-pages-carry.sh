#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# scripts/pages-carry.ts on fake deploys: a previous build.json without a
# shipped list (its hashed files and assets/ are kept, not .git or other
# files), one with it (only its files: what it carried itself goes), a
# name the new deploy has (left as it is); refused: a bad name, a missing
# file, a symlink (also a symlinked assets/), a bad name of the new
# deploy's own; and no previous deploy (only the list is written).
#   scripts/test-pages-carry.sh   -> PASS or FAIL
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
T=/Volumes/Optaine/fbsd-unkernel/pages-carry-test
rm -rf "$T"
mkdir -p "$T"
fail=0
check() { if eval "$2"; then echo "$1 ok"; else echo "$1 FAILED"; fail=1; fi; }
carry() { node "$TOP/scripts/pages-carry.ts" "$@" > "$T/out" 2>&1; }
# site DIR BUILDJSON FILE...: a fake deploy.
site() {
	d=$1 b=$2
	shift 2
	mkdir -p "$d/assets"
	printf '%s\n' "$b" > "$d/build.json"
	: > "$d/.nojekyll"
	echo page > "$d/index.html"
	echo example.org > "$d/CNAME"
	for f; do echo "$d $f" > "$d/$f"; done
}
shipped() { node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).shipped.join(" "))' "$1/build.json"; }

# The live site's build.json has no list.
site "$T/a" '{"files":{}}' kernel-000000000000000a.wasm minimal-000000000000000a.uzip assets/index-a.js
mkdir -p "$T/a/.git" && echo x > "$T/a/.git/HEAD"
site "$T/b" '{"files":{}}' kernel-000000000000000b.wasm minimal-000000000000000a.uzip assets/index-b.js
check "no list" 'carry "$T/a" "$T/b" &&
    [ "$(cat "$T/b/kernel-000000000000000a.wasm")" = "$T/a kernel-000000000000000a.wasm" ] &&
    [ "$(cat "$T/b/assets/index-a.js")" = "$T/a assets/index-a.js" ] &&
    [ "$(cat "$T/b/minimal-000000000000000a.uzip")" = "$T/b minimal-000000000000000a.uzip" ] &&
    [ ! -e "$T/b/.git" ] && [ "$(cat "$T/b/index.html")" = page ] &&
    [ "$(shipped "$T/b")" = "assets/index-b.js kernel-000000000000000b.wasm minimal-000000000000000a.uzip" ]'

# The next deploy keeps b's own files, not what b kept of a.
site "$T/c" '{"files":{}}' kernel-000000000000000c.wasm minimal-000000000000000c.uzip assets/index-c.js
check "one generation" 'carry "$T/b" "$T/c" &&
    [ -f "$T/c/kernel-000000000000000b.wasm" ] && [ -f "$T/c/minimal-000000000000000a.uzip" ] && [ -f "$T/c/assets/index-b.js" ] &&
    [ ! -e "$T/c/kernel-000000000000000a.wasm" ] && [ ! -e "$T/c/assets/index-a.js" ] &&
    grep -q "kept 3 file" "$T/out"'

site "$T/bad" '{"shipped":["../etc/passwd"]}'
site "$T/d" '{"files":{}}' kernel-d.wasm
check "bad name" '! carry "$T/bad" "$T/d" && grep -q "bad file name" "$T/out"'
site "$T/gone" '{"shipped":["kernel-x.wasm"]}'
check "missing file" '! carry "$T/gone" "$T/d" && grep -q "not a file" "$T/out"'
ln -s /etc/hosts "$T/gone/kernel-x.wasm"
check "symlink" '! carry "$T/gone" "$T/d" && grep -q "not a file" "$T/out"'

mkdir -p "$T/secret" && echo secret > "$T/secret/x.js"
site "$T/link" '{"shipped":["assets/x.js"]}'
rmdir "$T/link/assets" && ln -s ../secret "$T/link/assets"
check "symlinked directory" '! carry "$T/link" "$T/d" && grep -q "not a file" "$T/out" && [ ! -e "$T/d/assets/x.js" ]'
site "$T/f" '{"files":{}}' _helper-x.js
mv "$T/f/_helper-x.js" "$T/f/assets/"
check "own name" 'carry - "$T/f" && [ "$(shipped "$T/f")" = assets/_helper-x.js ]'
site "$T/g" '{"files":{}}' "bad name.js"
check "bad own name" '! carry - "$T/g" && grep -q "not a plain name" "$T/out"'
site "$T/old" '{"files":{}}' kernel-0123456789abcdef.wasm notes.log
site "$T/h" '{"files":{}}'
check "no list: hashed only" 'carry "$T/old" "$T/h" && [ -f "$T/h/kernel-0123456789abcdef.wasm" ] && [ ! -e "$T/h/notes.log" ]'

# The renderer's directory and the package repository, with pkg's names.
P='pkg/FreeBSD:16:aarch64'
site "$T/r" '{"files":{}}'
mkdir -p "$T/r/gl-0123456789abcdef" "$T/r/$P/All/Hashed"
for f in gl-0123456789abcdef/virgl.wasm "$P/meta.conf" "$P/All/Hashed/libdrm-2.4.134_1,1~2\$f8jpjxq7.pkg"; do echo "$f" > "$T/r/$f"; done
site "$T/s" '{"files":{}}'
mkdir -p "$T/s/$P" && echo new > "$T/s/$P/meta.conf"
check "renderer and packages" 'carry - "$T/r" && carry "$T/r" "$T/s" &&
    [ -f "$T/s/gl-0123456789abcdef/virgl.wasm" ] && [ -f "$T/s/$P/All/Hashed/libdrm-2.4.134_1,1~2\$f8jpjxq7.pkg" ] &&
    [ "$(cat "$T/s/$P/meta.conf")" = new ]'
site "$T/pbad" '{"shipped":["pkg/FreeBSD:16:aarch64/../../x","gl-x/virgl.wasm"]}'
check "bad package path" '! carry "$T/pbad" "$T/d" && grep -q "bad file name" "$T/out"'

site "$T/e" '{"files":{}}' kernel-e.wasm
check "first deploy" 'carry - "$T/e" && [ "$(shipped "$T/e")" = kernel-e.wasm ] &&
    [ "$(ls "$T/e" | wc -l | tr -d " ")" = 5 ]'

rm -rf "$T"
[ $fail -eq 0 ] && echo PASS || { echo FAIL; exit 1; }
