// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The Display tab's GL case (PLAN.md section 3.13, part G3), driven by
// scripts/test-display.sh: the page with ?gpu=1 boots with kwgpu's render
// node, so rc.d/wlandr starts the relay with --dmabuf virtgpu; Mesa and
// glmark2 are installed from the local repository of scripts/mkpkgcache.sh
// and our repository configured as the image has it (as
// tests/kwgpu-mesa-browser.mjs does); then
//   * glmark2-es2-wayland's build scene shows in a wland window with a
//     picture (many colours, not one), every commit names a resource
//     (the page's gpuCommits) and the link carries only messages (bytes
//     per commit under GPU_MAX);
//   * must-fail: the relay restarted without --dmabuf, the same run is
//     llvmpipe's frames in wl_shm buffers, each commit's pixels over the
//     link (bytes per commit over SHM_MIN) and no commit names a resource.
// Each run's frames per second are logged ("fps ...").
//   node display-gl-browser.mjs URL SHOTS REPO.TAR "OUR REPO FILES"
// PW names playwright-core's directory.
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots, repoTar, pkgFiles] = process.argv.slice(2);
const ABI = "FreeBSD:16:aarch64";
const OURS = "/var/cache/unkernel";
const REPO = "/var/cache/wlapps";
const PKG = `pkg -o REPOS_DIR=${REPO}.conf -o ASSUME_ALWAYS_YES=yes`;
const BOOT_MS = 240_000;
const INSTALL_MS = 60 * 60_000;
const RUN = "glmark2-es2-wayland -s 320x240 -b build:duration=10";
// Bytes per commit: a GPU commit is messages only (about 200 measured); a
// copied one is the frame's changed rows, LZ4-compressed by the relay's
// copy backend: glmark2's 320x240 build scene (300 KiB raw, mostly flat
// background) measured about 19 KiB. The gap keeps the two runs disjoint.
const GPU_MAX = 2048;
const SHM_MIN = 8 * 1024;
const ourConf = (dir) => `sed -e 's|^\\( *url:\\).*|\\1 "file://${dir}",|' /etc/pkg/unkernel.conf`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };
const check = (cond, name, why) => cond ? ok(name) : fail(name, why);

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI",
    "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on("pageerror", (e) => console.log("pageerror", e.message));
// The page's console errors, the first 20 (a stalled page may log one a
// frame); the log line does not match test-display.sh's FAIL summary.
let consoleErrors = 0;
page.on("console", (m) => {
	if (m.type() === "error" && ++consoleErrors <= 20)
		console.log(`console error: ${m.text().slice(0, 300)}`);
});
page.on("dialog", (d) => d.accept().catch(() => {}));
const tarServer = createServer((req, res) => {
	res.writeHead(200, { "content-type": "application/x-tar", "content-length": statSync(repoTar).size,
	    "access-control-allow-origin": "*" });
	createReadStream(repoTar).pipe(res);
});
await new Promise((r) => tarServer.listen(0, "127.0.0.1", r));
const tarUrl = `http://127.0.0.1:${tarServer.address().port}/repo.tar`;

const guest = (cmd, input) => page.evaluate(async ([cmd, input]) => {
	const x = await globalThis.fbsd.kernel().exec("sh", ["-c", cmd], input ? { input: new Uint8Array(input) } : undefined);
	return `${x.exitCode} ${x.stdout}${x.stderr}`;
}, [cmd, input ? [...input] : null]);
const rows = () => page.evaluate(() => document.querySelector("#term-1 .xterm-rows")?.textContent ?? "");
let origin;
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
const stats = () => page.evaluate(() => {
	const s = globalThis.fbsd.display()?.stats();
	return s ? { gpuCommits: s.gpuCommits, gpuImages: s.gpuImages, bytesIn: s.link?.bytesIn ?? 0, commits: s.link?.commits ?? 0 } : null;
});
// While glmark2 runs: its window's picture, sampled on a 16 by 16 grid of
// its canvas (distinct colours, and the share of the commonest).
const picture = () => page.evaluate(() => {
	const list = globalThis.fbsd.display()?.windows() ?? [];
	const w = list.find((x) => /glmark2/i.test(x.title)) ?? list.at(-1);
	const el = w && document.querySelector(`#display [data-wland-window="${CSS.escape(w.key)}"]`);
	const c = el?.tagName === "CANVAS" ? el : el?.querySelector("canvas");
	if (!c)
		return null;
	const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
	const seen = new Map();
	for (let y = 0; y < 16; y++)
		for (let x = 0; x < 16; x++) {
			const i = (Math.floor((y + 0.5) * c.height / 16) * c.width + Math.floor((x + 0.5) * c.width / 16)) * 4;
			const k = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
			seen.set(k, (seen.get(k) ?? 0) + 1);
		}
	return { title: w.title, w: c.width, h: c.height, colours: seen.size, top: Math.max(...seen.values()) / 256 };
});

// One glmark2 run in a window: its fps, the commits and link bytes it
// cost, and its picture midway.
async function glmark(name) {
	await shell("true", `${name}-ready`, 30_000);
	const s0 = await stats();
	await page.click("#term-1 .xterm-screen");
	await page.keyboard.type(`clear; ${RUN} > /tmp/${name}.log 2>&1; echo ${name}-$?\n`);
	let pic = null, status = null;
	const end = Date.now() + 600_000;
	while (Date.now() < end && (status = (await rows()).match(new RegExp(`${name}-(\\d+)`))?.[1] ?? null) === null) {
		const p = await picture().catch(() => null);
		if (p && (!pic || p.colours > pic.colours)) {
			pic = p;
			await page.screenshot({ path: `${shots}-${name}.png` }).catch(() => {});
		}
		await sleep(1000);
	}
	const s1 = await stats();
	const out = (await guest(`cat /tmp/${name}.log`)).slice(2);
	const fps = out.match(/FPS: (\d+)/)?.[1] ?? "none";
	const renderer = out.match(/GL_RENDERER: *(.*)/)?.[1] ?? "none";
	const commits = (s1?.commits ?? 0) - (s0?.commits ?? 0);
	const gpu = (s1?.gpuCommits ?? 0) - (s0?.gpuCommits ?? 0);
	const bytes = (s1?.bytesIn ?? 0) - (s0?.bytesIn ?? 0);
	const per = commits ? Math.round(bytes / commits) : -1;
	console.log(`fps ${name}: ${fps} (${renderer}), status ${status ?? "none: still running after 600 s"}`);
	console.log(`link ${name}: ${commits} commits, ${gpu} by resource, ${bytes} bytes in, ${per} per commit`);
	console.log(`picture ${name}: ${JSON.stringify(pic)}`);
	if (fps === "none" || status !== "0") {
		console.log(`glmark2 ${name}: ${out.trim().split("\n").slice(-8).join(" | ")}`);
		// The compositor's full counts (stats() above keeps four of them)
		// and where glmark2 and the relay are: "R" spinning, a wchan sleeping.
		const all = await page.evaluate(() => globalThis.fbsd.display()?.stats());
		console.log(`stats ${name}: ${JSON.stringify(all)}`);
		const ps = await guest("ps -axww -o pid,stat,wchan,time,args | grep -E '[g]lmark2|[w]landr'");
		console.log(`processes ${name}: ${ps.slice(2).trim().split("\n").join(" | ")}`);
	}
	// A glmark2 still running would take the next command typed.
	if (status === null) {
		await guest("pkill -9 glmark2");
		const end = Date.now() + 10_000;
		while (Date.now() < end && !new RegExp(`${name}-\\d+`).test(await rows()))
			await sleep(500);
		if (!new RegExp(`${name}-\\d+`).test(await rows()))
			console.log(`glmark2 ${name} did not exit after SIGKILL`);
	}
	check(status === "0" && fps !== "none", `glmark2 ${name} ran to its score`, `status ${status}, fps ${fps}`);
	return { fps, renderer, commits, gpu, per, pic };
}

try {
	await page.goto(url);
	await page.waitForFunction(() => /booted in/.test(document.getElementById("status").textContent), null, { timeout: BOOT_MS });
	ok("boot");
	origin = await page.evaluate(() => performance.timeOrigin);
	check(/^0 /.test(await guest("test -c /dev/dri/renderD128")), "render node", "no /dev/dri/renderD128");
	const ps = await guest("ps -axww -o args | grep '[w]landr --link'");
	check(/--dmabuf virtgpu:\/dev\/dri\/renderD128 --no-fence-wait/.test(ps), "relay with --dmabuf", ps);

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
	const files = pkgFiles.split(" ").filter((f) => f);
	const cp = await page.evaluate(async ([files, abi, dir]) => {
		for (const f of files) {
			const r = await fetch(new URL(`pkg/${abi}/${f}`, location.href));
			if (!r.ok)
				return `${f}: HTTP ${r.status}`;
			const x = await globalThis.fbsd.kernel().exec("sh", ["-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", `${dir}/${f}`],
			    { input: new Uint8Array(await r.arrayBuffer()) });
			if (x.exitCode !== 0)
				return `${f}: ${x.stdout}${x.stderr}`;
		}
		return "ok";
	}, [files, ABI, OURS]);
	if (cp !== "ok")
		throw new Error(`copying our repository: ${cp}`);
	const conf = await guest(`${ourConf(OURS)} > ${REPO}.conf/unkernel.conf`);
	if (!/^0 /.test(conf))
		throw new Error(`our repository's configuration: ${conf}`);

	await page.click("#tab-new");
	await page.waitForFunction(() => (document.querySelector("#term-1 .xterm-rows")?.textContent ?? "").includes("#"), null, { timeout: 90_000 });
	const t0 = Date.now();
	let st = await shell(`env REPOS_DIR=${REPO}.conf SIGNATURE_TYPE=none ASSUME_ALWAYS_YES=yes ` +
	    `pkg add ${REPO}/All/Hashed/pkg-[0-9]*.pkg > /tmp/pkg-pkg.log 2>&1`, "pkg-pkg", INSTALL_MS);
	if (st !== 0)
		throw new Error(`pkg add pkg: ${await guest("tail -5 /tmp/pkg-pkg.log")}`);
	// libglvnd by name: glmark2 dlopens libEGL.so.1, and neither its package
	// nor mesa-libs depends on libglvnd, which has it.
	st = await shell(`${PKG} install mesa-dri libglvnd glmark2 > /tmp/pkg-gl.log 2>&1`, "pkg-gl", INSTALL_MS);
	console.log(`time install ${((Date.now() - t0) / 1000).toFixed(1)} s`);
	if (st !== 0)
		throw new Error(`pkg install: ${await guest("tail -5 /tmp/pkg-gl.log")}`);
	ok("mesa and glmark2 installed");

	const g = await glmark("gpu");
	check(/^virgl/.test(g.renderer), "glmark2 renders on virgl", g.renderer);
	check(g.pic && g.pic.colours >= 8 && g.pic.top < 0.9, "the window shows glmark2's picture", JSON.stringify(g.pic));
	check(g.commits > 20 && g.gpu === g.commits, "every commit names a resource", `${g.gpu} of ${g.commits}`);
	check(g.per >= 0 && g.per < GPU_MAX, "link bytes per frame are the messages'", `${g.per} bytes per commit`);

	// Must-fail: the relay without --dmabuf (wland offers no linux-dmabuf).
	// Its socket where rc.d/wlandr puts it (every session's WAYLAND_DISPLAY).
	st = await shell("service wlandr stop > /dev/null && (umask 007 && env XDG_RUNTIME_DIR=/var/run/wayland daemon -f " +
	    "/usr/libexec/wlandr --link vsock:2:1023 --link-on-demand --buffers copy)", "relay-copy", 30_000);
	check(st === 0, "relay restarted without --dmabuf", `status ${st}`);
	const s = await glmark("shm");
	check(/^llvmpipe/.test(s.renderer), "glmark2 renders on llvmpipe without --dmabuf", s.renderer);
	check(s.gpu === 0 && s.per > SHM_MIN, "without --dmabuf each frame's bytes cross the link",
	    `${s.gpu} by resource, ${s.per} bytes per commit`);
	console.log(`fps: virgl ${g.fps}, llvmpipe ${s.fps}`);
} catch (e) {
	fail("display-gl", e?.stack ?? e);
	await page.screenshot({ path: `${shots}-failed.png` }).catch(() => {});
}
await browser.close();
tarServer.close();
console.log(failed ? `display-gl-browser: FAIL (${failed})` : "display-gl-browser: PASS");
process.exitCode = failed ? 1 : 0;
