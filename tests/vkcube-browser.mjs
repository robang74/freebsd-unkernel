// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Vulkan windows on the Display tab (PLAN.md section 3.14), driven by
// scripts/test-vkcube.sh: headless Chromium with WebGPU on SwiftShader and
// ANGLE on SwiftShader (the external present's OffscreenCanvas needs it),
// vulkan-loader and vulkan-tools from the local repository of
// scripts/mkpkgcache.sh; then
//   * the relay runs with --external-buffers and the page's compositor
//     offers wland's external buffers;
//   * `vkcube --wsi wayland` shows a window whose picture is the cube (not
//     one colour) and changes, and every commit is an external buffer the
//     page resolves on the Vulkan device (no pixels over the link);
//   * the same with KWVK_EXTERNAL=0: the ICD reads each frame back into a
//     wl_shm buffer, whose pixels cross the link, no external commit;
//   * `vkcube --wsi xcb` through xwayland-satellite runs its frames and
//     exits 0 (its window is logged, not required).
// Each run's frames per second (window commits per second) are logged
// ("fps ...").
//   node vkcube-browser.mjs URL SHOTS REPO.TAR
// PW names playwright-core's directory.
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots, repoTar] = process.argv.slice(2);
const REPO = "/var/cache/wlapps";
const PKG = `pkg -o REPOS_DIR=${REPO}.conf -o ASSUME_ALWAYS_YES=yes`;
const BOOT_MS = 240_000;
const INSTALL_MS = 60 * 60_000;
const WINDOW_MS = 300_000;
// Frames are counted over MEASURE_MS after WARM_MS of the window.
const WARM_MS = 10_000;
const MEASURE_MS = 20_000;
// Bytes per commit: an external commit is messages only; a readback
// commit carries the frame's changed rows (vkcube's 500x500 cube turns:
// most rows change), LZ4-compressed by the relay's copy backend.
const EXT_MAX = 2048;
const SHM_MIN = 8 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };
const check = (cond, name, why) => cond ? ok(name) : fail(name, why);

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI",
    "--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader",
    "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on("pageerror", (e) => console.log("pageerror", e.message));
let consoleErrors = 0;
page.on("console", (m) => {
	if ((m.type() === "error" || /\[vk\]|vk:|kwvk/.test(m.text())) && ++consoleErrors <= 40)
		console.log(`console ${m.type()}: ${m.text().slice(0, 300)}`);
});
page.on("dialog", (d) => d.accept().catch(() => {}));
const tarServer = createServer((req, res) => {
	res.writeHead(200, { "content-type": "application/x-tar", "content-length": statSync(repoTar).size,
	    "access-control-allow-origin": "*" });
	createReadStream(repoTar).pipe(res);
});
await new Promise((r) => tarServer.listen(0, "127.0.0.1", r));
const tarUrl = `http://127.0.0.1:${tarServer.address().port}/repo.tar`;

const guest = (cmd) => page.evaluate(async (cmd) => {
	const x = await globalThis.fbsd.kernel().exec("sh", ["-c", cmd]);
	return `${x.exitCode} ${x.stdout}${x.stderr}`;
}, cmd);
const rows = () => page.evaluate(() => document.querySelector("#term-1 .xterm-rows")?.textContent ?? "");
// A command typed into terminal tab 1; its status from "MARK-<status>".
async function shell(cmd, mark, timeout) {
	await page.click("#tab-1");
	await page.click("#term-1 .xterm-screen");
	await page.keyboard.type(`clear; ${cmd}; echo ${mark}-$?\n`);
	const re = new RegExp(`${mark}-(\\d+)`);
	const end = Date.now() + timeout;
	for (let i = 1; ; i++) {
		const m = (await rows()).match(re);
		if (m)
			return Number(m[1]);
		if (Date.now() > end)
			throw new Error(`no ${mark} line: ${(await rows()).trimEnd().slice(-300)}`);
		if (i % 60 === 0)
			console.log(`progress ${mark}: ${(await rows()).trimEnd().slice(-120)}`);
		await sleep(1000);
	}
}
const stats = () => page.evaluate(() => {
	const s = globalThis.fbsd.display()?.stats();
	return s ? { ext: s.extCommits, extImages: s.extImages, external: s.external,
	    bytesIn: s.link?.bytesIn ?? 0, commits: s.link?.commits ?? 0 } : null;
});
// The window's picture, sampled on a 16 by 16 grid of its canvas: the
// distinct colours, the share of the commonest and a hash of the samples.
const picture = (key) => page.evaluate((key) => {
	const el = document.querySelector(`#display [data-wland-window="${CSS.escape(key)}"]`);
	const c = el?.tagName === "CANVAS" ? el : el?.querySelector("canvas");
	if (!c || !c.width || !c.height)
		return null;
	// A copy on a 2d canvas: the window's own may be WebGL (wland's presenter).
	const t = document.createElement("canvas");
	t.width = c.width;
	t.height = c.height;
	const g = t.getContext("2d");
	g.drawImage(c, 0, 0);
	const d = g.getImageData(0, 0, c.width, c.height).data;
	const seen = new Map();
	let hash = 0;
	for (let y = 0; y < 16; y++)
		for (let x = 0; x < 16; x++) {
			const i = (Math.floor((y + 0.5) * c.height / 16) * c.width + Math.floor((x + 0.5) * c.width / 16)) * 4;
			const k = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
			seen.set(k, (seen.get(k) ?? 0) + 1);
			hash = (Math.imul(hash, 31) + k) | 0;
		}
	return { w: c.width, h: c.height, colours: seen.size, top: Math.max(...seen.values()) / 256, hash };
}, key);
const windows = () => page.evaluate(() => (globalThis.fbsd.display()?.windows() ?? []).map((w) => ({ key: w.key, title: w.title })));
async function noWindows() {
	await page.waitForFunction(() => (globalThis.fbsd.display()?.windows() ?? []).length === 0, null, { timeout: 30_000 })
	    .catch(async () => { throw new Error(`windows still open: ${JSON.stringify(await windows())}`); });
}

// One vkcube run on Wayland: its window, frames per second, commits by
// kind, link bytes per commit, and two pictures MEASURE_MS apart.
async function vkcube(name, env) {
	await shell("true", `${name}-ready`, 30_000);
	const old = (await windows()).map((w) => w.key);
	await page.click("#term-1 .xterm-screen");
	const t0 = Date.now();
	await page.keyboard.type(`clear; ${env} vkcube --wsi wayland > /tmp/${name}.log 2>&1 &\n`);
	const h = await page.waitForFunction((old) => {
		const w = (globalThis.fbsd.display()?.windows() ?? []).find((x) => !old.includes(x.key));
		return w ? { key: w.key, title: w.title } : null;
	}, old, { timeout: WINDOW_MS, polling: 500 }).catch(async (e) => {
		throw new Error(`no ${name} window (${e.message.split("\n")[0]}): ${(await guest(`tail -5 /tmp/${name}.log`)).slice(0, 600)}`);
	});
	const w = await h.jsonValue();
	console.log(`time ${name} first window ${((Date.now() - t0) / 1000).toFixed(1)} s ("${w.title}")`);
	await sleep(WARM_MS);
	const s0 = await stats();
	const p0 = await picture(w.key);
	const m0 = Date.now();
	await sleep(MEASURE_MS);
	const s1 = await stats();
	const p1 = await picture(w.key);
	const secs = (Date.now() - m0) / 1000;
	await page.screenshot({ path: `${shots}-${name}.png` }).catch(() => {});
	const alive = /^0 /.test(await guest("pgrep -x vkcube"));
	await guest("pkill -x vkcube; true");
	await noWindows();
	const out = (await guest(`cat /tmp/${name}.log`)).slice(2).trim();
	const commits = (s1?.commits ?? 0) - (s0?.commits ?? 0);
	const ext = (s1?.ext ?? 0) - (s0?.ext ?? 0);
	const extImages = (s1?.extImages ?? 0) - (s0?.extImages ?? 0);
	const bytes = (s1?.bytesIn ?? 0) - (s0?.bytesIn ?? 0);
	const r = { fps: (commits / secs).toFixed(1), commits, ext, extImages, per: commits ? Math.round(bytes / commits) : -1, p0, p1, alive, out };
	console.log(`fps ${name}: ${r.fps} (${commits} commits in ${secs.toFixed(1)} s)`);
	console.log(`link ${name}: ${ext} external (${extImages} resolved), ${r.per} bytes per commit; page external buffers: ${s1?.external}`);
	console.log(`picture ${name}: ${JSON.stringify(p0)} then ${JSON.stringify(p1)}`);
	if (out)
		console.log(`vkcube ${name}: ${out.split("\n").slice(-6).join(" | ").slice(0, 600)}`);
	check(alive, `vkcube ${name} ran until stopped`, out.slice(0, 400));
	const drawn = (p) => p && p.colours >= 4 && p.top < 0.95;
	check(drawn(p0) && drawn(p1) && p0.hash !== p1.hash, `vkcube ${name}'s window shows a turning cube`,
	    `${JSON.stringify(p0)} then ${JSON.stringify(p1)}`);
	return r;
}

try {
	await page.goto(url);
	await page.waitForFunction(() => /booted in/.test(document.getElementById("status").textContent), null, { timeout: BOOT_MS });
	ok("boot");
	const ver = await guest("/usr/libexec/wlandr --version 2>&1");
	console.log(`wlandr: ${ver.slice(2).trim().split("\n").join(" | ").slice(0, 400)}`);
	const ps = await guest("ps -axww -o args | grep '[w]landr --link'");
	check(/ external-buffers( |$)/m.test(ver) && /--external-buffers/.test(ps), "relay with --external-buffers", ps.slice(2).trim());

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
	await page.click("#tab-new");
	await page.waitForFunction(() => (document.querySelector("#term-1 .xterm-rows")?.textContent ?? "").includes("#"), null, { timeout: 90_000 });
	const t0 = Date.now();
	let st = await shell(`env REPOS_DIR=${REPO}.conf SIGNATURE_TYPE=none ASSUME_ALWAYS_YES=yes ` +
	    `pkg add ${REPO}/All/Hashed/pkg-[0-9]*.pkg > /tmp/pkg-pkg.log 2>&1`, "pkg-pkg", INSTALL_MS);
	if (st !== 0)
		throw new Error(`pkg add pkg: ${await guest("tail -5 /tmp/pkg-pkg.log")}`);
	st = await shell(`${PKG} install vulkan-loader vulkan-tools > /tmp/pkg-vk.log 2>&1`, "pkg-vk", INSTALL_MS);
	console.log(`time install ${((Date.now() - t0) / 1000).toFixed(1)} s`);
	if (st !== 0)
		throw new Error(`pkg install: ${await guest("tail -5 /tmp/pkg-vk.log")}`);
	ok("vulkan installed");

	const e = await vkcube("external", "");
	check(e.ext > 0 && e.ext === e.commits && e.extImages === e.ext, "every commit is an external buffer", `${e.ext} of ${e.commits}, ${e.extImages} resolved`);
	check(e.per >= 0 && e.per < EXT_MAX, "external commits carry no pixels", `${e.per} bytes per commit`);
	const b = await vkcube("readback", "env KWVK_EXTERNAL=0");
	check(b.ext === 0 && b.per > SHM_MIN, "with KWVK_EXTERNAL=0 each frame's pixels cross the link", `${b.ext} external, ${b.per} bytes per commit`);
	console.log(`fps: external ${e.fps}, readback ${b.fps}`);

	// X11: vkcube's xcb surface through xwayland-satellite (readback by
	// XPutImage), a fixed number of frames: it must run them all and exit 0;
	// its window is logged, not required (a short run may end first).
	st = await shell(`${PKG} install xwayland-satellite > /tmp/pkg-x11.log 2>&1`, "pkg-x11", INSTALL_MS);
	if (st !== 0)
		throw new Error(`pkg install xwayland-satellite: ${await guest("tail -5 /tmp/pkg-x11.log")}`);
	await page.click("#term-1 .xterm-screen");
	const x0 = Date.now();
	await page.keyboard.type(`clear; vkcube --wsi xcb --c 150 > /tmp/xcb.log 2>&1; echo xcb-$?\n`);
	let xwin = null, xst = null;
	while (Date.now() - x0 < WINDOW_MS && (xst = (await rows()).match(/xcb-(\d+)/)?.[1] ?? null) === null) {
		const ws = await windows();
		if (!xwin && ws.length) {
			xwin = ws[0];
			const p = await picture(xwin.key).catch(() => null);
			console.log(`xcb window after ${((Date.now() - x0) / 1000).toFixed(1)} s: ${JSON.stringify(xwin)} ${JSON.stringify(p)}`);
			await page.screenshot({ path: `${shots}-xcb.png` }).catch(() => {});
		}
		await sleep(1000);
	}
	const xo = (await guest("cat /tmp/xcb.log")).slice(2).trim();
	console.log(`xcb: status ${xst ?? "none"} after ${((Date.now() - x0) / 1000).toFixed(1)} s, window ${xwin ? "shown" : "none"}: ${xo.split("\n").slice(-6).join(" | ").slice(0, 600)}`);
	if (xst === null)
		await guest("pkill -9 vkcube; true");
	check(xst === "0", "vkcube --wsi xcb runs its frames", `status ${xst}: ${xo.slice(0, 300)}`);
	console.log("gtk4: not in the package cache (GSK_RENDERER=vulkan gtk4-demo not run)");
} catch (e) {
	fail("vkcube", e?.stack ?? e);
	await page.screenshot({ path: `${shots}-failed.png` }).catch(() => {});
}
await browser.close();
tarServer.close();
console.log(failed ? `vkcube-browser: FAIL (${failed})` : "vkcube-browser: PASS");
process.exitCode = failed ? 1 : 0;
