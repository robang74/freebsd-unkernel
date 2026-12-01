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
import { execFileSync } from "node:child_process";
import { createReadStream, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

const W = "/Volumes/Optaine/fbsd-unkernel";
const STRIP = process.env.LLVM_STRIP ?? "/usr/local/opt/llvm/bin/llvm-strip";
const files: Record<string, string> = {
	"/kernel.wasm": process.env.FBSD_KERNEL ?? `${W}/kernel-main.wasm`,
	"/minimal.uzip": process.env.FBSD_ROOT ?? `${W}/distro/minimal.uzip`,
};

function images(): Plugin {
	let outDir = "dist";
	return {
		name: "fbsd-images",
		configResolved(c) {
			outDir = path.resolve(c.root, c.build.outDir);
		},
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				const file = files[(req.url ?? "").split("?")[0]];
				if (!file) return next();
				if (!existsSync(file)) {
					res.statusCode = 404;
					res.end(`${file} not found: run scripts/kbuild.sh and scripts/kboot.sh, and scripts/mkdistro.sh`);
					return;
				}
				const st = statSync(file);
				res.setHeader("content-type", file.endsWith(".wasm") ? "application/wasm" : "application/octet-stream");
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
			for (const [url, file] of Object.entries(files)) {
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
	plugins: [images()],
	server: { headers: isolation, fs: { allow: [".", "../unkernel/js"] } },
	preview: { headers: isolation },
	build: { target: "esnext" },
});
