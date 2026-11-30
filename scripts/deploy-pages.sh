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
# HEAD pushed to $KERNEL_REMOTE, and the unkernel commit (kwemu, host) must
# be on its public remote. The page links both (build.json).
set -eu
PAGES_REPO=${PAGES_REPO:-stass/freebsd-unkernel}
KERNEL_REPO=${KERNEL_REPO:-stass/freebsd-src-wasm}
KERNEL_REMOTE=${KERNEL_REMOTE:-pub}
TOP=$(cd "$(dirname "$0")/.." && pwd)
SRC=$TOP/freebsd-src
W=/Volumes/Optaine/fbsd-unkernel

die() { echo "deploy-pages: $*" >&2; exit 1; }

[ -z "$(git -C "$SRC" status --porcelain --untracked-files=no)" ] ||
    die "freebsd-src has uncommitted changes"
kernel=$(git -C "$SRC" rev-parse HEAD)
git -C "$SRC" fetch -q "$KERNEL_REMOTE"
git -C "$SRC" branch -r --contains "$kernel" | grep -q "^ *$KERNEL_REMOTE/" ||
    die "freebsd-src $kernel is not pushed to $KERNEL_REMOTE"
unkernel=$(git -C "$TOP/unkernel" rev-parse HEAD)
[ -z "$(git -C "$TOP/unkernel" status --porcelain --untracked-files=no)" ] ||
    die "unkernel has local changes"
git -C "$TOP/unkernel" fetch -q origin
git -C "$TOP/unkernel" branch -r --contains "$unkernel" | grep -q origin/ ||
    die "unkernel $unkernel is not on its public remote"
unkernel_repo=$(git -C "$TOP/unkernel" remote get-url origin |
    sed -e 's|^git@github.com:|https://github.com/|' -e 's|\.git$||')

"$TOP/scripts/kbuild.sh" kernel.full
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
[ -f "$W/rootfs/root.tar" ] || "$TOP/scripts/mkroot.sh"

cd "$TOP/web"
[ -d node_modules ] || npm install
rm -rf dist
npx vite build
owner=${PAGES_REPO%/*}
name=${PAGES_REPO#*/}
cat > dist/build.json <<EOT
{
  "kernel": "$kernel",
  "kernelRepo": "https://github.com/$KERNEL_REPO",
  "unkernel": "$unkernel",
  "unkernelRepo": "$unkernel_repo",
  "site": "https://github.com/$PAGES_REPO",
  "built": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOT
touch dist/.nojekyll

cd dist
git init -q -b gh-pages
git add -A
git -c user.name="$(git -C "$TOP" config user.name)" \
    -c user.email="$(git -C "$TOP" config user.email)" \
    commit -q -m "Boot page: kernel $kernel, unkernel $unkernel"
git push -q -f "https://github.com/$PAGES_REPO.git" gh-pages
rm -rf .git
gh api "repos/$PAGES_REPO/pages" >/dev/null 2>&1 ||
    gh api -X POST "repos/$PAGES_REPO/pages" -f "source[branch]=gh-pages" \
        -f "source[path]=/" >/dev/null
echo "https://$owner.github.io/$name/"
