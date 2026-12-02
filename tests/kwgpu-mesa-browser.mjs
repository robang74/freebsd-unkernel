// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Mesa's virgl driver on kwgpu's render node (PLAN.md section 3.13, part
// G2), in headless Chromium with WebGL2 from SwiftShader and unkernel's
// renderer (virgl.wasm; the page's ?gpu=1). scripts/test-kwgpu-mesa.sh
// serves the page and runs this. Mesa comes from the local repository of
// scripts/mkpkgcache.sh (libdrm with distro/patches/libdrm), so no
// network is used:
//   * libdrm is ours; `eglinfo -B -p surfaceless` with no GALLIUM_DRIVER
//     names virgl (without -p eglinfo tries every platform, and the
//     result of each is logged, not checked);
//   * glread (tests/gl/glread.c) passes on virgl, and fails when told to
//     expect another colour;
//   * a snapshot while `glread -h` holds its context is refused and names
//     virtio-gpu; after it exits one is taken;
//   * with the node removed eglinfo names llvmpipe, not virgl.
// The ioctls glread makes and those that fail are logged ("ioctls ...",
// from truss), and the page's console errors are counted ("console ...").
// With LIBDRM (a libdrm.so.2 for the guest) the virgl checks run with it
// first in the library path: the must-fail run for the official library.
//   node tests/kwgpu-mesa-browser.mjs URL SHOTS-PREFIX REPO-TAR GLREAD [LIBDRM]
// (PW: playwright-core's directory)
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots, repoTar, glreadBin, libdrm] = process.argv.slice(2);
const BOOT_MS = 240_000;
const INSTALL_MS = 60 * 60_000;
const REPO = "/var/cache/wlapps";
const PKG = `pkg -o REPOS_DIR=${REPO}.conf -o ASSUME_ALWAYS_YES=yes`;
// The environment of the GL commands: no GALLIUM_DRIVER, and the library
// under test first when there is one.
const ENV = `env -u GALLIUM_DRIVER EGL_PLATFORM=surfaceless${libdrm ? " LD_LIBRARY_PATH=/tmp/libdrm" : ""}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };
const check = (cond, name, why) => cond ? ok(name) : fail(name, why);

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI",
    "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on("pageerror", (e) => console.log("pageerror", e.message));
// The renderer's WebGL errors (formats SwiftShader lacks) come by the
// hundred: each distinct one is counted and listed at the end.
const consoleErrors = new Map();
page.on("console", (m) => m.type() === "error" && consoleErrors.set(m.text().slice(0, 200), (consoleErrors.get(m.text().slice(0, 200)) ?? 0) + 1));
page.on("dialog", (d) => d.accept().catch(() => {}));
// The repository's tar, served on a port of its own (too large for a route).
const tarServer = createServer((req, res) => {
	res.writeHead(200, { "content-type": "application/x-tar", "content-length": statSync(repoTar).size,
	    "access-control-allow-origin": "*" });
	createReadStream(repoTar).pipe(res);
});
await new Promise((r) => tarServer.listen(0, "127.0.0.1", r));
const tarUrl = `http://127.0.0.1:${tarServer.address().port}/repo.tar`;

// A guest command through the kernel handle: "status output".
const guest = (cmd, input) => page.evaluate(async ([cmd, input]) => {
	const x = await globalThis.fbsd.kernel().exec("sh", ["-c", cmd], input ? { input: new Uint8Array(input) } : undefined);
	return `${x.exitCode} ${x.stdout}${x.stderr}`;
}, [cmd, input ? [...input] : null]);
const rows = () => page.evaluate(() => document.querySelector("#term-1 .xterm-rows")?.textContent ?? "");
// A long command typed into terminal tab 1; its status from "MARK-<status>".
// The tab goes away when its shell exits, the kernel stops or the page
// reloads (the dev server reloads it on an edit under web/, and the guest
// boots again): that fails at once, naming a reload when there was one.
async function shell(cmd, mark, timeout) {
	await page.click("#tab-1");
	await page.click("#term-1 .xterm-screen");
	await page.keyboard.type(`${cmd}; echo ${mark}-$?\n`);
	const re = new RegExp(`${mark}-(\\d+)`);
	const end = Date.now() + timeout;
	for (let i = 1; ; i++) {
		const m = (await rows()).match(re);
		if (m)
			return Number(m[1]);
		if (!(await page.$("#term-1")))
			throw new Error(`terminal tab 1 closed during ${mark}: ${await page.evaluate(() => performance.timeOrigin) === origin ?
			    "its shell exited or the kernel stopped" : "the page reloaded"}`);
		if (Date.now() > end)
			throw new Error(`no ${mark} line: ${(await rows()).trimEnd().slice(-300)}`);
		if (i % 60 === 0)
			console.log(`progress ${mark}: ${(await rows()).trimEnd().slice(-120)}`);
		await sleep(1000);
	}
}
// A snapshot's outcome: "taken" or the refusal's message.
const snapshot = () => page.evaluate(async () => {
	try {
		await globalThis.fbsd.kernel().snapshot();
		return "taken";
	} catch (e) {
		return `refused: ${e?.message ?? e}`;
	}
});
// kwgpu's wired bytes, buffers and open files.
const counts = async () => (await guest("sysctl -n dev.kwgpu.0.wired dev.kwgpu.0.buffers dev.kwgpu.0.files | tr '\\n' ' '")).slice(2);
// The page's start, to tell a reload from a closed tab.
let origin;
const renderer = (out) => out.match(/renderer: (.*)/)?.[1] ?? "(none)";

try {
	await page.goto(url);
	await page.waitForFunction(() => /booted in/.test(document.getElementById("status").textContent), null, { timeout: BOOT_MS });
	ok("boot");
	origin = await page.evaluate(() => performance.timeOrigin);
	console.log(`motd: ${(await guest("head -3 /etc/motd")).slice(2).trim().split("\n")[0]}`);
	check(/^0 /.test(await guest("test -c /dev/dri/renderD128")), "render node", "no /dev/dri/renderD128");

	const r = await page.evaluate(async ([repo, tarUrl]) => {
		const b = new Uint8Array(await (await fetch(tarUrl)).arrayBuffer());
		const x = await globalThis.fbsd.kernel().exec("sh", ["-c",
		    `mkdir -p ${repo} ${repo}.conf && tar -xf - -C ${repo} && ` +
		    `printf 'wlapps: { url: "file://${repo}", signature_type: "none", enabled: yes }\\n' > ${repo}.conf/wlapps.conf`],
		    { input: b });
		return `${x.exitCode} ${x.stdout}${x.stderr}`;
	}, [REPO, tarUrl]);
	if (!/^0 /.test(r))
		throw new Error(`copying the repository: ${r}`);
	ok("repository copied");
	const put = await guest("cat > /tmp/glread && chmod 755 /tmp/glread", readFileSync(glreadBin));
	if (!/^0 /.test(put))
		throw new Error(`copying glread: ${put}`);
	if (libdrm) {
		const l = await guest("mkdir -p /tmp/libdrm && cat > /tmp/libdrm/libdrm.so.2", readFileSync(libdrm));
		if (!/^0 /.test(l))
			throw new Error(`copying ${libdrm}: ${l}`);
		console.log(`libdrm under test: ${libdrm}`);
	}

	await page.click("#tab-new");
	await page.waitForFunction(() => (document.querySelector("#term-1 .xterm-rows")?.textContent ?? "").includes("#"), null, { timeout: 90_000 });
	let t0 = Date.now();
	let st = await shell(`env REPOS_DIR=${REPO}.conf SIGNATURE_TYPE=none ASSUME_ALWAYS_YES=yes ` +
	    `pkg add ${REPO}/All/Hashed/pkg-[0-9]*.pkg > /tmp/pkg-pkg.log 2>&1`, "pkg-pkg", INSTALL_MS);
	if (st !== 0)
		throw new Error(`bootstrapping pkg: status ${st}: ${await guest("tail -5 /tmp/pkg-pkg.log")}`);
	st = await shell(`${PKG} install mesa-dri mesa-demos > /tmp/pkg-mesa.log 2>&1`, "pkg-mesa", INSTALL_MS);
	console.log(`time install mesa ${((Date.now() - t0) / 1000).toFixed(1)} s`);
	if (st !== 0)
		throw new Error(`pkg install mesa-dri mesa-demos: status ${st}: ${await guest("tail -8 /tmp/pkg-mesa.log")}`);
	ok("mesa installed");
	// Ours (mklibdrm.sh's annotation), with its files as packed.
	const v = (await guest("pkg query %v libdrm; pkg annotate -S libdrm kwgpu-libdrm; pkg check -s libdrm && echo sums-ok")).slice(2).trim();
	check(/distro\/patches\/libdrm/.test(v) && /sums-ok/.test(v), `libdrm ${v.split("\n")[0]} is ours`, v);

	// eglinfo names virgl, chosen by the loader (no GALLIUM_DRIVER).
	const info = await guest(`${ENV} eglinfo -B -p surfaceless 2>&1`);
	console.log(`eglinfo: ${info.split("\n").filter((l) => /renderer|platform|driver|vendor/i.test(l)).join(" | ").slice(0, 600)}`);
	check(/renderer: virgl/.test(info), "eglinfo names virgl", info.slice(0, 600));
	const all = await guest(`${ENV} eglinfo -B 2>&1`);
	console.log(`eglinfo on every platform: status ${all.split(" ")[0]}: ${all.split("\n").filter((l) => /platform:|renderer|warning|error/i.test(l)).join(" | ").slice(0, 900)}`);

	// glread on virgl; told to expect another colour it fails.
	const g = await guest(`${ENV} /tmp/glread 2>&1`);
	console.log(g.slice(2).trim().split("\n").map((l) => `glread> ${l}`).join("\n"));
	check(/^0 /.test(g) && /glread: PASS/.test(g), "glread passes", g.slice(0, 400));
	check(/renderer virgl/.test(g), "glread renders on virgl", g.slice(0, 200));
	// What Mesa asked of the node: each ioctl command with its count, and
	// the ones that failed with their errno.
	const kd = await guest(`${ENV} truss -o /tmp/glread.truss /tmp/glread > /dev/null 2>&1; ` +
	    "[ -s /tmp/glread.truss ] || echo 'no truss output'; " +
	    "grep '^ioctl(' /tmp/glread.truss | sed -E 's/^ioctl\\([0-9]+,(0x[0-9a-f]+).*(= [0-9]+|ERR#[0-9]+).*/\\1 \\2/' | " +
	    "sort | uniq -c | tr -s ' \\n' ' '");
	console.log(`ioctls (count, command, result): ${kd.slice(2).trim()}`);
	// One GET_CAPS fails: pipe_loader_drm.c's native-context probe asks
	// for capset 6 (VIRTGPU_DRM_CAPSET_DRM), which the host lacks; the one
	// that passes is virgl's capset 2 (a refusal there would show a second,
	// for its fallback to capset 1). Nothing else fails.
	// truss shows no ioctl's argument, so the capsets are Mesa's source's.
	const calls = kd.slice(2).match(/\d+ 0x[0-9a-f]+ (= \d+|ERR#\d+)/g) ?? [];
	const refused = calls.filter((c) => /ERR#/.test(c));
	check(calls.includes("1 0xc0186449 = 0") && refused.length === 1 && refused[0] === "1 0xc0186449 ERR#22",
	    "only the native-context probe fails", kd.slice(0, 400));
	const bad = await guest(`${ENV} /tmp/glread -e 00ff00 2>&1`);
	check(!/^0 /.test(bad) && /glread: FAIL/.test(bad), "glread expecting 00ff00 fails", bad.slice(0, 300));

	// A snapshot while glread holds its context is refused.
	await guest(`${ENV} /tmp/glread -h > /tmp/hold.out 2>&1 & echo $! > /tmp/hold.pid`);
	for (let i = 0; i < 120 && !/holding|FAIL/.test(await guest("cat /tmp/hold.out")); i++)
		await sleep(500);
	const held = await guest("cat /tmp/hold.out");
	if (!/holding/.test(held))
		throw new Error(`glread -h did not hold: ${held}`);
	console.log(`held: wired buffers files ${await counts()}`);
	const s1 = await snapshot();
	console.log(`snapshot while held: ${s1.slice(0, 200)}`);
	check(/^refused: .*virtio-gpu/.test(s1), "snapshot refused while glread holds its context", s1);
	await guest("kill $(cat /tmp/hold.pid); sleep 1; true");
	let s2 = "";
	for (let i = 0; i < 20 && (s2 = await snapshot()) !== "taken"; i++)
		await sleep(500);
	check(s2 === "taken", "snapshot taken after glread exits", s2);
	console.log(`after: wired buffers files ${await counts()}`);

	// With the node removed Mesa falls back to llvmpipe.
	await guest("rm /dev/dri/renderD128");
	const sw = await guest(`${ENV} eglinfo -B -p surfaceless 2>&1`);
	console.log(`eglinfo without the node: ${renderer(sw)}`);
	check(/renderer: llvmpipe/.test(sw) && !/renderer: virgl/.test(sw), "without the node eglinfo names llvmpipe", sw.slice(0, 400));
} catch (e) {
	fail("kwgpu-mesa", e?.stack ?? e);
	await page.screenshot({ path: `${shots}-failed.png` }).catch(() => {});
}
for (const [text, n] of consoleErrors)
	console.log(`console x${n}: ${text}`);
await browser.close();
tarServer.close();
console.log(failed ? `kwgpu-mesa-browser: FAIL (${failed})` : "kwgpu-mesa-browser: PASS");
process.exitCode = failed ? 1 : 0;
