// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Keep the previous deploy's files on the site for one more deploy
// (scripts/deploy-pages.sh). Each deploy replaces the gh-pages branch, and
// its files are named by content hash, so without this a deploy removes
// the files a running tab still uses: its root image, read lazily with
// Range requests, answers 404 and the guest gets EIO; a load that got the
// previous build.json from the CDN's cache (up to ten minutes) fails too.
//   node scripts/pages-carry.ts PREV DIST
// DIST is the new site (its build.json written). Its build.json gets
// `shipped`: the files this deploy built (all but build.json, index.html,
// CNAME and .nojekyll). PREV is the previous deploy's tree (a checkout of
// gh-pages), or - for none; the files its build.json lists as `shipped`
// (a build.json without the list, from before the list existed: its
// hashed files and assets/) are copied into DIST unless DIST has a file of
// that name. Only one previous generation is kept: the files PREV itself
// carried are not in its list. Exits 1 if a name (DIST's own or PREV's) is
// not a plain name (in the top directory, assets/, the renderer's gl-<hash>/
// or the package repository's pkg/<ABI>/), or a listed file is not
// a regular file inside PREV or is too large for GitHub.

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync,
    writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";

const FIXED = new Set(["build.json", "index.html", "CNAME", ".nojekyll"]);
// Package files have pkg's characters: xwayland-satellite-0.8.3_1,1~2$xnk1amm5.pkg.
const NAME = /^((assets|gl-[0-9a-f]{16})\/[A-Za-z0-9_][A-Za-z0-9._-]*|[A-Za-z0-9_][A-Za-z0-9._-]*|pkg\/FreeBSD:[0-9]+:[a-z0-9]+\/(All\/Hashed\/)?[A-Za-z0-9_][A-Za-z0-9._,~$+-]*)$/;
// What a deploy before `shipped` built: the hashed files and vite's assets.
const HASHED = /^((kernel|minimal|instant)-[0-9a-f]{16}\.[a-z.]+|assets\/.*)$/;
// GitHub refuses a file of 100 MiB or more.
const FILE_MAX = 100 * 1024 * 1024;
const MiB = (n: number) => `${(n / 1048576).toFixed(1)} MiB`;

function die(msg: string): never {
	console.error(`pages-carry: ${msg}`);
	process.exit(1);
}

// The files under `dir`, as paths relative to it; not .git and the like.
function files(dir: string, sub = ""): string[] {
	const out: string[] = [];
	for (const e of readdirSync(join(dir, sub), { withFileTypes: true })) {
		if (e.name.startsWith(".") && e.name !== ".nojekyll")
			continue;
		const p = sub ? `${sub}/${e.name}` : e.name;
		if (e.isDirectory())
			out.push(...files(dir, p));
		else if (e.isFile())
			out.push(p);
	}
	return out;
}
const own = (dir: string) => files(dir).filter((p) => !FIXED.has(p)).sort();
const total = (dir: string) => files(dir).reduce((n, p) => n + statSync(join(dir, p)).size, 0);

const [prev, dist] = process.argv.slice(2);
if (!prev || !dist)
	die("usage: node scripts/pages-carry.ts PREV|- DIST");

const buildFile = join(dist, "build.json");
const build = JSON.parse(readFileSync(buildFile, "utf8")) as Record<string, unknown>;
build.shipped = own(dist);
for (const name of build.shipped as string[])
	if (!NAME.test(name))
		die(`this deploy has a file whose name is not a plain name: ${JSON.stringify(name)}`);
writeFileSync(buildFile, JSON.stringify(build, null, 1) + "\n");

if (prev === "-") {
	console.log(`pages-carry: no previous deploy; the site is ${MiB(total(dist))}`);
	process.exit(0);
}
let was: { shipped?: unknown };
try {
	was = JSON.parse(readFileSync(join(prev, "build.json"), "utf8"));
} catch (e) {
	die(`the previous deploy's build.json: ${(e as Error).message}`);
}
let names: string[];
if (was.shipped === undefined)
	names = own(prev).filter((p) => HASHED.test(p));
else if (Array.isArray(was.shipped) && was.shipped.every((n) => typeof n === "string"))
	names = was.shipped as string[];
else
	die("the previous deploy's build.json has a bad shipped list");
const top = realpathSync(prev) + sep;
let n = 0, bytes = 0;
for (const name of names) {
	if (!NAME.test(name) || FIXED.has(name))
		die(`the previous deploy lists a bad file name: ${JSON.stringify(name)}`);
	if (existsSync(join(dist, name)))
		continue;
	// Not through a symlink anywhere on the path (assets/ may be one).
	const src = join(prev, name);
	const st = lstatSync(src, { throwIfNoEntry: false });
	if (!st?.isFile() || !realpathSync(src).startsWith(top))
		die(`the previous deploy's ${name} is not a file in ${prev}`);
	const size = st.size;
	if (size >= FILE_MAX)
		die(`the previous deploy's ${name} is ${MiB(size)}: GitHub refuses a file this large`);
	mkdirSync(dirname(join(dist, name)), { recursive: true });
	copyFileSync(src, join(dist, name));
	n++;
	bytes += size;
}
console.log(`pages-carry: kept ${n} file(s) of the previous deploy (${MiB(bytes)}); the site is ${MiB(total(dist))}`);
