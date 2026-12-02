#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the kernel from the committed freebsd-src wasm branch, build the
# boot page and publish it on GitHub Pages (the gh-pages branch of
# $PAGES_REPO, one commit, replaced on each deploy).
#   scripts/deploy-pages.sh
# The kernel contains GPL code, so the script refuses to publish a kernel
# whose source is not public: the freebsd-src tree must be clean and its
# HEAD in $KERNEL_REPO on GitHub, and the unkernel commit (kwemu, host)
# in unkernel's public repository. The page links both (build.json).
# The site ships the kernel and the root image under names made from their
# SHA-256, and the default machine saved at its shell prompt
# (scripts/mkinstant.ts), which a first load starts from (web/src/instant.ts);
# build.json names them all.
#   DEPLOY_DRY_RUN=1 scripts/deploy-pages.sh
# builds web/dist as a deploy would, without the source checks and without
# publishing it.
set -eu
PAGES_REPO=${PAGES_REPO:-stass/freebsd-unkernel}
# The page's own domain (a CNAME record to OWNER.github.io): the page gets
# an origin of its own, not the one every github.io page of the owner
# shares. The CNAME file keeps it set across these force-pushed deploys.
# PAGES_DOMAIN= (empty) serves it at OWNER.github.io/REPO/ and clears the
# custom domain: remove the DNS record then, or another GitHub user could
# claim the name (the owner's verified domains prevent that).
PAGES_DOMAIN=${PAGES_DOMAIN-freebsd.deglitch.com}
case $PAGES_DOMAIN in
*[!A-Za-z0-9.-]*) echo "deploy-pages: bad PAGES_DOMAIN: $PAGES_DOMAIN" >&2; exit 1 ;;
esac
KERNEL_REPO=${KERNEL_REPO:-stass/freebsd-src-wasm}
# unkernel with this port's own commits (branch freebsd); upstream's
# commits are in it too.
UNKERNEL_REPO=${UNKERNEL_REPO:-stass/unkernel}
TOP=$(cd "$(dirname "$0")/.." && pwd)
SRC=$TOP/freebsd-src
W=/Volumes/Optaine/fbsd-unkernel

DRY=${DEPLOY_DRY_RUN:-}

die() { echo "deploy-pages: $*" >&2; exit 1; }

# public REPO SHA: is commit SHA in the GitHub repository REPO?
public() { gh api "repos/$1/commits/$2" --jq .sha >/dev/null 2>&1; }
kernel=$(git -C "$SRC" rev-parse HEAD)
unkernel=$(git -C "$TOP/unkernel" rev-parse HEAD)
if [ -z "$DRY" ]; then
	[ -z "$(git -C "$SRC" status --porcelain --untracked-files=no)" ] ||
	    die "freebsd-src has uncommitted changes"
	public "$KERNEL_REPO" "$kernel" ||
	    die "freebsd-src $kernel is not in $KERNEL_REPO: push it first"
	[ -z "$(git -C "$TOP/unkernel" status --porcelain --untracked-files=no)" ] ||
	    die "unkernel has local changes"
	public "$UNKERNEL_REPO" "$unkernel" ||
	    die "unkernel $unkernel is not in $UNKERNEL_REPO: push it first"
fi
unkernel_repo=https://github.com/$UNKERNEL_REPO

"$TOP/scripts/kbuild.sh" kernel.full
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
"$TOP/scripts/mkdistro.sh"

cd "$TOP/web"
[ -d node_modules ] || npm install
rm -rf dist
npx vite build
owner=${PAGES_REPO%/*}
name=${PAGES_REPO#*/}

# The default machine, saved from the kernel and the root dist/ ships
# (the build strips the kernel's DWARF). mkinstant refuses a machine with
# ssh host keys or entropy files on its data disk: everyone would get them.
mkdir -p "$W"
inst=$(mktemp -d "$W/deploy-instant.XXXXXX")
trap 'rm -rf "$inst"' EXIT
node "$TOP/scripts/mkinstant.ts" dist/kernel.wasm dist/minimal.uzip "$inst" ||
    die "scripts/mkinstant.ts failed: no instant boot artifact"
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
ksum=$(sha dist/kernel.wasm)
rsum=$(sha dist/minimal.uzip)
kname=kernel-$(echo "$ksum" | cut -c1-16).wasm
rname=minimal-$(echo "$rsum" | cut -c1-16).uzip
mv dist/kernel.wasm "dist/$kname"
mv dist/minimal.uzip "dist/$rname"
cp "$inst"/instant-*.gz dist/
INST=$inst KSUM=$ksum RSUM=$rsum KNAME=$kname RNAME=$rname \
KERNEL=$kernel KERNEL_REPO=https://github.com/$KERNEL_REPO \
UNKERNEL=$unkernel UNKERNEL_REPO=$unkernel_repo \
SITE=https://github.com/$PAGES_REPO BUILT=$(date -u +%Y-%m-%dT%H:%M:%SZ) \
node -e '
const fs = require("node:fs");
const e = process.env;
const m = JSON.parse(fs.readFileSync(`${e.INST}/instant.json`, "utf8"));
if (m.kernel !== e.KSUM || m.root !== e.RSUM) {
	console.error("deploy-pages: instant.json belongs to another kernel or root image");
	process.exit(1);
}
const b = {
	kernel: e.KERNEL, kernelRepo: e.KERNEL_REPO,
	unkernel: e.UNKERNEL, unkernelRepo: e.UNKERNEL_REPO,
	site: e.SITE, built: e.BUILT,
	files: { kernel: e.KNAME, root: e.RNAME },
	instant: m,
};
fs.writeFileSync("dist/build.json", JSON.stringify(b, null, 1) + "\n");
' || exit 1
touch dist/.nojekyll
[ -z "$PAGES_DOMAIN" ] || printf '%s\n' "$PAGES_DOMAIN" > dist/CNAME
if [ -n "$DRY" ]; then
	echo "deploy-pages: dry run: $TOP/web/dist is not published"
	exit 0
fi

cd dist
git init -q -b gh-pages
git add -A
git -c user.name="$(git -C "$TOP" config user.name)" \
    -c user.email="$(git -C "$TOP" config user.email)" \
    commit -q -m "Boot page: kernel $kernel, unkernel $unkernel"
git push -q -f "https://github.com/$PAGES_REPO.git" gh-pages
rm -rf .git
# Pushing gh-pages usually turns Pages on by itself; turn it on if not.
gh api "repos/$PAGES_REPO/pages" >/dev/null 2>&1 ||
    gh api -X POST "repos/$PAGES_REPO/pages" -f "source[branch]=gh-pages" \
        -f "source[path]=/" >/dev/null 2>&1 ||
    gh api "repos/$PAGES_REPO/pages" >/dev/null ||
    die "cannot turn on GitHub Pages for $PAGES_REPO"
if [ -n "$PAGES_DOMAIN" ]; then
	# Over http the page is not a secure context (no OPFS) and the relay
	# refuses its origin. The certificate comes some time after the
	# domain is first set; until then this fails and only warns.
	gh api -X PUT "repos/$PAGES_REPO/pages" -F https_enforced=true \
	    >/dev/null 2>&1 ||
	    echo "deploy-pages: HTTPS not enforced yet (no certificate?)" >&2
	echo "https://$PAGES_DOMAIN/"
else
	echo "https://$owner.github.io/$name/"
fi
