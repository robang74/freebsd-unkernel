// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The boot page. unkernel's browser SDK is imported from source
// (../unkernel/js), as unkernel's own page does. The kernel and the root
// image are build output, not part of the repository: the dev server
// answers /kernel.wasm and /minimal.uzip (with Range requests, which the
// disk reads lazily) from the scratch volume (FBSD_KERNEL and FBSD_ROOT
// override the paths); a build copies them into
// dist/, the kernel without its DWARF (llvm-strip --strip-debug keeps the
// name section, so traces still name functions). The site is relative
// (base "./"), so it can be served under any path, e.g. GitHub Pages.
// With FBSD_INSTANT=DIR (scripts/mkinstant.ts's output), the dev server
// also answers /build.json with the shipped snapshot's manifest
// (DIR/instant.json) and the files it names, as a deploy does
// (scripts/deploy-pages.sh), so the page can start from it. With
// FBSD_DISTROS=FILE (a JSON list as deploy-pages.sh writes build.json's
// `distros`), /build.json lists those images too
// (scripts/test-desktop-browser.sh).
// wland's client (src/wayland.ts, "wland/client" and "wland/wland.wasm")
// is lib/ of the wland checkout (../wland) at the commit the image's relay
// was built from, which mkdistro.sh records in distro/wlandr.rev: the page
// and the relay speak the same wire version by construction, and
// rebuilding the image with another relay (scripts/mkdistro.sh, its
// WLAND_REV) moves the page with it at the next start or build. Each
// commit's lib/ (with wland's LICENSE: MPL-2.0 and MIT) is extracted once
// to the scratch volume; FBSD_WLAND_REV names another commit (for an
// FBSD_ROOT image of another relay).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const W = "/Volumes/Optaine/fbsd-unkernel";
const STRIP = process.env.LLVM_STRIP ?? "/usr/local/opt/llvm/bin/llvm-strip";
const files: Record<string, string> = {
	"/kernel.wasm": process.env.FBSD_KERNEL ?? `${W}/kernel-main.wasm`,
	"/minimal.uzip": process.env.FBSD_ROOT ?? `${W}/distro/minimal.uzip`,
};
const INSTANT = process.env.FBSD_INSTANT;
const DISTROS = process.env.FBSD_DISTROS;
// The one origin, besides the page's, the page takes a root image from
// (src/distro.ts imageUrl()): FBSD_IMAGE_STORE, the Blob store's public
// base URL (deploy-pages.sh sets it from scripts/local.env's BLOB_BASE_URL;
// the store's token never reaches the page) or the dev server test's
// second origin. Unset, images come from beside the page only. https, but
// for a loopback origin (the test's).
function imageStore(v: string | undefined): string {
	if (!v)
		return "";
	const u = new URL(v);
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
	if ((u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) || u.username || u.password ||
	    u.pathname !== "/" || u.search || u.hash || v.replace(/\/$/, "") !== u.origin)
		throw new Error(`FBSD_IMAGE_STORE is not an https origin: ${v}`);
	return u.origin;
}
const IMAGE_STORE = imageStore(process.env.FBSD_IMAGE_STORE);
// unkernel's GL renderer (virglrenderer for WebGL2: virgl.mjs and
// virgl.wasm), for GPU acceleration, and guest Vulkan's translator
// (kwvk-naga.wasm), for Vulkan (main.ts), from scripts/mkvirgl.sh: served
// and copied into a build as they are (deploy-pages.sh moves them into a
// directory named by their hash).
const GL = process.env.FBSD_GL ?? `${W}/gl-wasm`;
const glFiles: Record<string, string> = {
	"/virgl.mjs": `${GL}/virgl.mjs`,
	"/virgl.wasm": `${GL}/virgl.wasm`,
	"/kwvk-naga.wasm": `${GL}/kwvk-naga.wasm`,
};
// Our package repository (scripts/mkpkgrepo.sh), served under /pkg/ as a
// deploy publishes it (the guest's /etc/pkg/unkernel.conf names the
// site's; the tests copy it into the guest from here). Not in a build:
// deploy-pages.sh checks it and adds it.
const PKG = path.resolve(process.env.FBSD_PKGREPO ?? `${W}/pkgrepo`);
function pkgFile(url: string): string | undefined {
	if (!url.startsWith("/pkg/"))
		return undefined;
	let rel: string;
	try {
		rel = decodeURIComponent(url.slice(1));
	} catch {
		return undefined;
	}
	const file = path.resolve(PKG, rel);
	return file.startsWith(PKG + path.sep) && !rel.split("/").includes("..") ? file : undefined;
}

function wlandLib(): string {
	const revFile = `${W}/distro/wlandr.rev`;
	const rev = (process.env.FBSD_WLAND_REV ??
	    (existsSync(revFile) ? readFileSync(revFile, "utf8") : "")).trim();
	if (!/^[0-9a-f]{40}$/.test(rev))
		throw new Error(`no relay commit in ${revFile} (or FBSD_WLAND_REV): run scripts/mkdistro.sh`);
	const dir = `${W}/wland-web/${rev}`;
	if (!existsSync(`${dir}/lib/client.ts`)) {
		const tmp = `${dir}.tmp.${process.pid}`;
		rmSync(tmp, { recursive: true, force: true });
		mkdirSync(tmp, { recursive: true });
		const wland = fileURLToPath(new URL("../wland", import.meta.url));
		// Each step throws on failure (a commit not in the checkout).
		execFileSync("git", ["-C", wland, "archive", "-o", `${tmp}/lib.tar`, rev, "lib", "LICENSE"], { stdio: "inherit" });
		execFileSync("tar", ["-xf", `${tmp}/lib.tar`, "-C", tmp]);
		rmSync(`${tmp}/lib.tar`);
		if (!existsSync(`${tmp}/lib/client.ts`) || !existsSync(`${tmp}/lib/wland.wasm`))
			throw new Error(`wland ${rev} has no lib/client.ts and lib/wland.wasm`);
		rmSync(dir, { recursive: true, force: true });
		renameSync(tmp, dir);
	}
	return dir;
}
const WLAND = wlandLib();

// The FBSD_INSTANT manifest and files: read at each request, so a new
// artifact is served without a restart.
const manifest = () => JSON.parse(readFileSync(path.join(INSTANT!, "instant.json"), "utf8"));
function instantFile(url: string): string | undefined {
	if (!INSTANT)
		return undefined;
	const m = manifest();
	const name = url.slice(1);
	return name === m.snapshot?.file || name === m.template?.file ? path.join(INSTANT, name) : undefined;
}
// A snapshot restored over another root image than its own would give the
// kernel caches that do not match the disk: build.json offers it only for
// the kernel and root served (as deploy-pages.sh checks), else none.
const hashes = new Map<string, [string, string]>();
function sha256(file: string): string {
	const st = statSync(file);
	const key = `${st.size}-${st.mtimeMs}`;
	const h = hashes.get(file);
	if (h?.[0] === key)
		return h[1];
	const sum = createHash("sha256").update(readFileSync(file)).digest("hex");
	hashes.set(file, [key, sum]);
	return sum;
}
function instantJson(): object {
	if (!INSTANT)
		return {};
	const m = manifest();
	if (m.kernel === sha256(files["/kernel.wasm"]) && m.root === sha256(files["/minimal.uzip"]))
		return { instant: m };
	console.warn(`${INSTANT}/instant.json was made from another kernel or root image: not offered`);
	return {};
}
function buildJson(): string {
	return JSON.stringify({ ...instantJson(), ...(DISTROS ? { distros: JSON.parse(readFileSync(DISTROS, "utf8")) } : {}) });
}

function images(): Plugin {
	let outDir = "dist";
	return {
		name: "fbsd-images",
		configResolved(c) {
			outDir = path.resolve(c.root, c.build.outDir);
		},
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				const url = (req.url ?? "").split("?")[0];
				if ((INSTANT || DISTROS) && url === "/build.json") {
					res.setHeader("content-type", "application/json");
					res.setHeader("cache-control", "no-cache");
					res.end(buildJson());
					return;
				}
				const file = files[url] ?? glFiles[url] ?? instantFile(url) ?? pkgFile(url);
				if (!file) return next();
				if (!existsSync(file) || !statSync(file).isFile()) {
					res.statusCode = 404;
					res.end(`${file} not found: run scripts/kbuild.sh and scripts/kboot.sh, scripts/mkdistro.sh, ` +
					    "scripts/mkvirgl.sh and scripts/mkpkgrepo.sh");
					return;
				}
				const st = statSync(file);
				res.setHeader("content-type", file.endsWith(".wasm") ? "application/wasm" :
				    file.endsWith(".mjs") ? "text/javascript" : "application/octet-stream");
				res.setHeader("cache-control", "no-cache");
				res.setHeader("accept-ranges", "bytes");
				res.setHeader("etag", `"${st.size}-${st.mtimeMs}"`);
				const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
				let start = 0;
				let end = st.size - 1;
				if (m) {
					start = Number(m[1]);
					end = m[2] ? Math.min(Number(m[2]), end) : end;
					if (start > end) {
						res.statusCode = 416;
						res.setHeader("content-range", `bytes */${st.size}`);
						res.end();
						return;
					}
					res.statusCode = 206;
					res.setHeader("content-range", `bytes ${start}-${end}/${st.size}`);
				}
				res.setHeader("content-length", end - start + 1);
				createReadStream(file, { start, end }).pipe(res);
			});
		},
		closeBundle() {
			mkdirSync(outDir, { recursive: true });
			for (const [url, file] of Object.entries({ ...files, ...glFiles })) {
				if (!existsSync(file))
					throw new Error(`${file} not found: run scripts/mkvirgl.sh`);
				const out = path.join(outDir, url);
				if (url.endsWith(".wasm")) execFileSync(STRIP, ["--strip-debug", "-o", out, file]);
				else copyFileSync(file, out);
			}
		},
	};
}

const isolation = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };

export default defineConfig({
	base: "./",
	define: { __IMAGE_STORE__: JSON.stringify(IMAGE_STORE) },
	plugins: [images()],
	resolve: {
		alias: [
			{ find: /^wland\/client$/, replacement: `${WLAND}/lib/client.ts` },
			{ find: /^wland\/wland\.wasm/, replacement: `${WLAND}/lib/wland.wasm` },
		],
	},
	server: { headers: isolation, fs: { allow: [".", "../unkernel/js", WLAND] } },
	preview: { headers: isolation },
	build: { target: "esnext" },
});
