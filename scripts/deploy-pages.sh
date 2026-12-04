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
# in unkernel's public repository. The page and the image also carry wland
# (the compositor's wasm, MPL-2.0; the relay in the image): its commit,
# the one mkdistro.sh built the relay from (distro/wlandr.rev), must be in
# $WLAND_REPO. The page links all three (build.json).
# The site ships the kernel and the root image under names made from their
# SHA-256, and the default machine saved at its shell prompt
# (scripts/mkinstant.ts), which a first load starts from (web/src/instant.ts);
# build.json names them all.
# GPU acceleration (a page setting) needs unkernel's GL renderer, and
# Vulkan (another) its translator, which ship in a directory named by
# their hash (gl-<hash>/virgl.mjs, virgl.wasm and kwvk-naga.wasm, from
# scripts/mkvirgl.sh; build.json records the unkernel
# commit it was built from, which must be public), and our libdrm and
# xwayland-satellite, which guests take from our package repository at
# pkg/FreeBSD:16:aarch64/ (scripts/mkpkgrepo.sh; the image's
# /etc/pkg/unkernel.conf). The deploy
# refuses a repository that scripts/pkgrepo-verify.ts does not accept
# with the image's key, and an image whose unkernel.conf names another site.
# The previous deploy's files stay on the site for one more deploy
# (scripts/pages-carry.ts), so that a tab still running it, or a load that
# got its build.json from the CDN's cache, finds them: the root image is
# read lazily, and a file gone answers 404 (the page then asks for a
# reload). The site is then two deploys' files, about 135 MB (each file
# well under GitHub's 100 MiB limit; Pages allows 1 GB). Two deploys
# within the CDN's ten minutes can still strand a load of the first.
# The desktop image (PLAN.md section 3.15; scripts/mkdesktop.sh) is over
# GitHub's file limit, so it is published to the Vercel Blob store by
# deploy/blob/publish.ts, in parts of 64 MiB, desktop-<sha16>-<size>-<i>.part
# (sha16: the whole image's; size: the part size): Blob's CDN caches no object over 512 MB,
# and an uncached range takes 200-300 ms to its first byte where a cached
# one takes about 100 (PLAN.md 3.15). Each part is uploaded only when it is
# not in the store yet and then read back whole (its SHA-256 compared), a
# present one checked with Range reads against the local file, and none is
# ever deleted (a running tab keeps its image). The
# deploy refuses a desktop image built on another minimal image than the
# one it publishes (distro/desktop.id records the base, minimal.id the
# minimal image's id). build.json lists both images in `distros` (name,
# url, size, sha256, image id; desktop has `parts`, each a url and a size,
# for `url`); the page cannot read the size from Blob's responses. The token is in ~/.config/freebsd-unkernel/blob-token (mode
# 0600, the token alone), not in scripts/local.env, which scripts source:
# deploy/blob/env.ts reads it for publish.ts. The page takes an off-site
# image from that store only: the build fixes its BLOB_BASE_URL in the page (FBSD_IMAGE_STORE,
# web/vite.config.ts). The desktop image's packages (GPL ones among them) are
# FreeBSD's official packages, whose source is the public ports tree and
# its distfiles; our libdrm's is distro/patches/libdrm and
# scripts/mklibdrm.sh over the port's distfile, and our
# xwayland-satellite's (MPL 2.0) distro/patches/xwayland-satellite and
# scripts/mksatellite.sh over the port's distfile and the crates its
# Cargo.lock pins.
#   DESKTOP=0 scripts/deploy-pages.sh
# deploys without the desktop image (no `desktop` in distros).
#   DEPLOY_DRY_RUN=1 scripts/deploy-pages.sh
# builds web/dist as a deploy would, without the source checks and without
# publishing it; DEPLOY_PREVIOUS=DIR takes the previous deploy's tree from
# DIR instead of the gh-pages branch (a dry run without it keeps nothing).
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
# wland with this port's own commits (branch freebsd).
WLAND_REPO=${WLAND_REPO:-stass/wland}
TOP=$(cd "$(dirname "$0")/.." && pwd)
SRC=$TOP/freebsd-src
W=/Volumes/Optaine/fbsd-unkernel

DRY=${DEPLOY_DRY_RUN:-}
DESKTOP=${DESKTOP:-1}
prev=${DEPLOY_PREVIOUS:-}
[ -z "$prev" ] || prev=$(cd "$prev" && pwd) || exit 1

die() { echo "deploy-pages: $*" >&2; exit 1; }
case $DESKTOP in
0|1) ;;
*) die "DESKTOP is 0 or 1" ;;
esac
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
# isid NAME ID: is ID an image id of NAME (NAME-, 16 hex digits)?
isid() {
	case ${2#"$1"-} in
	"$2"|*[!0-9a-f]*) return 1 ;;
	esac
	[ ${#2} -eq $((${#1} + 17)) ]
}

# public REPO SHA: can anyone see commit SHA in the GitHub repository REPO?
# Asked without credentials, so a private repository fails.
public() {
	curl -fsS -o /dev/null -H "Accept: application/vnd.github+json" \
	    "https://api.github.com/repos/$1/commits/$2" 2>/dev/null
}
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
DISTRO_OUT= "$TOP/scripts/mkdistro.sh"
read -r mid msum < "$W/distro/minimal.id" ||
    die "no $W/distro/minimal.id: run scripts/mkdistro.sh"
isid minimal "$mid" || die "bad image id in $W/distro/minimal.id"
DIMG=$W/distro/desktop.uzip
if [ "$DESKTOP" = 1 ]; then
	read -r did dsum dbase < "$W/distro/desktop.id" ||
	    die "no desktop image: run scripts/mkdesktop.sh, or deploy with DESKTOP=0"
	isid desktop "$did" && isid minimal "$dbase" ||
	    die "bad image ids in $W/distro/desktop.id"
	[ "$dbase" = "$mid" ] ||
	    die "the desktop image is built on $dbase, not on this deploy's $mid: run scripts/mkdesktop.sh"
	[ "$(sha "$DIMG")" = "$dsum" ] ||
	    die "$DIMG is not the image desktop.id describes: run scripts/mkdesktop.sh"
	# The warm set (scripts/mkwarm.sh): the image's hash, then its ranges.
	dwarm=$(cat "$W/distro/desktop.warm" 2>/dev/null) || dwarm=
	[ "$(printf '%s\n' "$dwarm" | head -1)" = "$dsum" ] ||
	    die "no warm set of $DIMG in $W/distro/desktop.warm: run scripts/mkwarm.sh"
	dwarm=$(printf '%s\n' "$dwarm" | tail -n +2)
fi
# The page's wland is the relay's commit: vite builds the one checked here
# (FBSD_WLAND_REV, web/vite.config.ts).
wland=$(cat "$W/distro/wlandr.rev")
case $wland in
*[!0-9a-f]*) die "bad wland commit in $W/distro/wlandr.rev: $wland" ;;
esac
[ ${#wland} -eq 40 ] || die "bad wland commit in $W/distro/wlandr.rev: $wland"
if [ -z "$DRY" ]; then
	public "$WLAND_REPO" "$wland" ||
	    die "wland $wland is not in $WLAND_REPO: push it first"
fi
export FBSD_WLAND_REV=$wland
# The renderer vite takes (web/vite.config.ts) is built from the unkernel
# commit whose host the page runs.
GLDIR=${FBSD_GL:-$W/gl-wasm}
glrev=$(cat "$GLDIR/unkernel.rev" 2>/dev/null) ||
    die "no $GLDIR/unkernel.rev: run scripts/mkvirgl.sh"
[ "$glrev" = "$unkernel" ] ||
    die "the renderer in $GLDIR is unkernel $glrev's, not $unkernel's: run scripts/mkvirgl.sh"
PKGABI=FreeBSD:16:aarch64
PKGPUB=$TOP/distro/usr/share/keys/unkernel/pkg.pub
[ -n "$PAGES_DOMAIN" ] ||
    die "PAGES_DOMAIN is empty: distro/etc/pkg/unkernel.conf needs the site's own domain"
grep -qF "url: \"https://$PAGES_DOMAIN/pkg/\${ABI}\"," "$TOP/distro/etc/pkg/unkernel.conf" ||
    die "distro/etc/pkg/unkernel.conf does not name https://$PAGES_DOMAIN/pkg/: guests would not find our libdrm"

# The store the page takes the desktop image from: its public base URL,
# read and checked by deploy/blob/env.ts as publish.ts reads it (the token
# stays unread).
store=
if [ "$DESKTOP" = 1 ]; then
	store=$(node --input-type=module -e \
	    'const { store } = await import(process.argv[1]); console.log(store().base);' \
	    "$TOP/deploy/blob/env.ts") || die "the Blob store settings in scripts/local.env were refused (see above)"
fi
export FBSD_IMAGE_STORE=$store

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
tmp=$(mktemp -d "$W/deploy.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
inst=$tmp/instant
mkdir "$inst"
node "$TOP/scripts/mkinstant.ts" dist/kernel.wasm dist/minimal.uzip "$inst" ||
    die "scripts/mkinstant.ts failed: no instant boot artifact"
ksum=$(sha dist/kernel.wasm)
rsum=$(sha dist/minimal.uzip)
kname=kernel-$(echo "$ksum" | cut -c1-16).wasm
rname=minimal-$(echo "$rsum" | cut -c1-16).uzip
[ "$rsum" = "$msum" ] ||
    die "the page's minimal.uzip is not $W/distro/minimal.id's image"
rsize=$(stat -f %z dist/minimal.uzip)
mv dist/kernel.wasm "dist/$kname"
mv dist/minimal.uzip "dist/$rname"
gname=gl-$(cat dist/virgl.mjs dist/virgl.wasm dist/kwvk-naga.wasm | shasum -a 256 | cut -c1-16)
mkdir "dist/$gname"
mv dist/virgl.mjs dist/virgl.wasm dist/kwvk-naga.wasm "dist/$gname/"
mkdir -p dist/pkg
cp -R "$W/pkgrepo/pkg/$PKGABI" dist/pkg/ ||
    die "no package repository in $W/pkgrepo: run scripts/mkpkgrepo.sh"
node "$TOP/scripts/pkgrepo-verify.ts" "dist/pkg/$PKGABI" "$PKGPUB" ||
    die "our package repository does not verify: run scripts/mkpkgrepo.sh"
cp "$inst"/instant-*.gz dist/
# The desktop image, in the Blob store before build.json names it (a dry
# run says what it would upload). 64 MiB parts: under the CDN's 512 MB,
# and under the 100 MB object measured to cache; a multiple of the disk's
# 256 KiB chunk, which HttpBaseOptions.parts needs.
DPART=67108864
dparts= dsize=
if [ "$DESKTOP" = 1 ]; then
	dsize=$(stat -f %z "$DIMG")
	dstem=desktop-$(echo "$dsum" | cut -c1-16)
	[ "$TOP/deploy/blob/node_modules/.package-lock.json" -nt "$TOP/deploy/blob/package-lock.json" ] ||
	    (cd "$TOP/deploy/blob" && npm ci --ignore-scripts --no-audit --no-fund)
	out=$(node "$TOP/deploy/blob/publish.ts" ${DRY:+--dry-run} --part-size $DPART "$DIMG" "$dstem.uzip") ||
	    die "the desktop image is not in the Blob store"
	# What publish.ts hashed and uploaded is the image desktop.id names,
	# in the parts this deploy asked for, each in this store: line i is
	# "<store>/<stem>-<DPART>-<i>.part SIZE", SIZE min(DPART, rest of the
	# image), and there are exactly ceil(size / DPART) lines. (publish.ts
	# takes the image's own name, $dstem.uzip, for the stem.)
	read -r usize usum <<EOF
$out
EOF
	[ "$usize" = "$dsize" ] && [ "$usum" = "$dsum" ] ||
	    die "$DIMG changed during the deploy"
	dparts=$(printf '%s\n' "$out" | tail -n +2)
	printf '%s\n' "$dparts" | awk -v s="$store/$dstem-$DPART-" -v p=$DPART -v n="$dsize" '
	    NF != 2 || $2 !~ /^[0-9]+$/ || $1 != s (NR - 1) ".part" ||
	    $2 != (n - (NR - 1) * p < p ? n - (NR - 1) * p : p) { bad = 1 }
	    END { exit bad || NR != int((n + p - 1) / p) }' ||
	    die "deploy/blob/publish.ts printed parts outside $store, or not this image's"
fi
INST=$inst KSUM=$ksum RSUM=$rsum KNAME=$kname RNAME=$rname GNAME=$gname GL=$glrev \
MID=$mid RSIZE=$rsize DPARTS=$dparts DSIZE=$dsize DSUM=${dsum:-} DID=${did:-} DWARM=${dwarm:-} \
KERNEL=$kernel KERNEL_REPO=https://github.com/$KERNEL_REPO \
UNKERNEL=$unkernel UNKERNEL_REPO=$unkernel_repo \
WLAND=$wland WLAND_REPO=https://github.com/$WLAND_REPO \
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
	wland: e.WLAND, wlandRepo: e.WLAND_REPO,
	site: e.SITE, built: e.BUILT,
	gl: e.GL,
	files: { kernel: e.KNAME, root: e.RNAME, gl: e.GNAME },
	instant: m,
	distros: [{ name: "minimal", url: e.RNAME, size: Number(e.RSIZE), sha256: e.RSUM, image: e.MID }],
};
if (e.DPARTS) {
	const parts = e.DPARTS.split("\n").map((l) => ({ url: l.split(" ")[0], size: Number(l.split(" ")[1]) }));
	// The warm set, held to what the page takes (web/src/distro.ts warm()):
	// ranges inside the image, at most 64 MiB in whole 256 KiB chunks.
	const K = 262144, size = Number(e.DSIZE);
	let bytes = 0;
	const prefetch = e.DWARM.split("\n").map((l) => {
		const m = /^([0-9]+) ([0-9]+)$/.exec(l);
		const r = m ? [Number(m[1]), Number(m[2])] : [-1, 0];
		bytes += (Math.ceil((r[0] + r[1]) / K) - Math.floor(r[0] / K)) * K;
		return r;
	});
	if (prefetch.some(([o, n]) => !Number.isSafeInteger(o) || !Number.isSafeInteger(n) || o < 0 || n <= 0 || n > size - o) ||
	    bytes > 64 * 1024 * 1024) {
		console.error("deploy-pages: bad warm set in distro/desktop.warm: run scripts/mkwarm.sh");
		process.exit(1);
	}
	b.distros.push({ name: "desktop", parts, size, sha256: e.DSUM, image: e.DID, prefetch });
}
fs.writeFileSync("dist/build.json", JSON.stringify(b, null, 1) + "\n");
' || exit 1
touch dist/.nojekyll
[ -z "$PAGES_DOMAIN" ] || printf '%s\n' "$PAGES_DOMAIN" > dist/CNAME
# The previous deploy: the gh-pages branch as it is (none before the first
# deploy; any other failure to read it stops the deploy). The push
# replaces only that commit (or no branch), so two deploys at once cannot
# drop each other's files.
lease=
if [ -z "$prev" ] && [ -z "$DRY" ]; then
	rc=0
	git ls-remote -q --exit-code "https://github.com/$PAGES_REPO.git" \
	    refs/heads/gh-pages > /dev/null || rc=$?
	case $rc in
	0)
		prev=$tmp/prev
		git clone -q --depth 1 --single-branch --branch gh-pages \
		    "https://github.com/$PAGES_REPO.git" "$prev" ||
		    die "cannot fetch the gh-pages branch of $PAGES_REPO"
		lease=--force-with-lease=gh-pages:$(git -C "$prev" rev-parse HEAD)
		;;
	2) lease=--force-with-lease=gh-pages: ;;
	*) die "cannot read the branches of $PAGES_REPO" ;;
	esac
fi
node "$TOP/scripts/pages-carry.ts" "${prev:--}" dist ||
    die "cannot keep the previous deploy's files"
if [ -n "$DRY" ]; then
	echo "deploy-pages: dry run: $TOP/web/dist is not published"
	exit 0
fi

cd dist
git init -q -b gh-pages
git add -A
git -c user.name="$(git -C "$TOP" config user.name)" \
    -c user.email="$(git -C "$TOP" config user.email)" \
    commit -q -m "Boot page: kernel $kernel, unkernel $unkernel, wland $wland"
git push -q ${lease:--f} "https://github.com/$PAGES_REPO.git" gh-pages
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
