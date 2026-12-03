// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Real Wayland and X apps in the page's Display tab, in headless Chromium
// at device scale 2 (scripts/test-wlapps.sh serves the page and runs this).
// The packages come from a local repository (scripts/mkpkgcache.sh: one tar
// the test serves to the page and copies into the guest through the
// kernel handle, fbsd.kernel().exec), so no network is used. From a
// terminal tab, as a user would (pkg itself first, from the same
// repository):
//   * pkg install foot dejavu; foot maps a window, and a command typed
//     into it runs (its file appears) and changes the window's pixels;
//   * a user made with adduser(8) is in video (/etc/adduser.conf), and
//     foot started as that user through `su -l` maps a window;
//   * pkg install gtk3; gtk3-demo maps a window;
//   * pkg install xeyes: with no xwayland-satellite the relay refuses it
//     (it fails, not hangs), and with DISPLAY unset it fails; then pkg
//     install xwayland-satellite, with the relay as booted (no restart):
//     xeyes on DISPLAY=:0 (the login's) maps a window that follows the
//     pointer.
// Each install and each first window is timed ("time ..." lines).
//   node tests/wlapps-browser.mjs URL SHOTS-PREFIX REPO-TAR  (PW: playwright-core's directory)
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots, repoTar] = process.argv.slice(2);
const BOOT_MS = 240_000;
const INSTALL_MS = 60 * 60_000;
const WINDOW_MS = 10 * 60_000;
const DPR = 2;
// Where the guest keeps the repository, and pkg's configuration for it.
const REPO = "/var/cache/wlapps";
// The guest user the test makes with adduser(8).
const USER = "wlapps";
const PKG = `pkg -o REPOS_DIR=${REPO}.conf -o ASSUME_ALWAYS_YES=yes`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };
const time = (what, ms) => console.log(`time ${what} ${(ms / 1000).toFixed(1)} s`);

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: DPR, colorScheme: "light" });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("pageerror", e.message));
page.on("console", (m) => m.type() === "error" && console.log("console", m.text()));
page.on("dialog", (d) => d.accept().catch(() => {}));
// The repository's tar, served to the page by the test on a port of its
// own (too large for a Playwright route, whose body is one string).
const tarServer = createServer((req, res) => {
	res.writeHead(200, { "content-type": "application/x-tar", "content-length": statSync(repoTar).size,
	    "access-control-allow-origin": "*" });
	createReadStream(repoTar).pipe(res);
});
await new Promise((r) => tarServer.listen(0, "127.0.0.1", r));
const tarUrl = `http://127.0.0.1:${tarServer.address().port}/repo.tar`;

const rows = (n) => page.evaluate((n) => document.querySelector(`#term-${n} .xterm-rows`)?.textContent ?? "", n);
// Run a guest command through the kernel handle: "status output".
const guest = (cmd) => page.evaluate(async (cmd) => {
	const x = await globalThis.fbsd.kernel().exec("sh", ["-c", cmd]);
	return `${x.exitCode} ${x.stdout}${x.stderr}`;
}, cmd);
// Type a command line into terminal tab 1 (selected and clicked first) and
// wait for its "MARK-<status>" line: the status. The echoed command has
// "MARK-$?". While it runs, the terminal's last row and the tail of
// `watch` (a guest file) are logged each minute.
async function shell(cmd, mark, timeout, watch) {
	await page.click("#tab-1");
	await page.click("#term-1 .xterm-screen");
	await page.keyboard.type(`${cmd}; echo ${mark}-$?\n`);
	const re = new RegExp(`${mark}-(\\d+)`);
	const end = Date.now() + timeout;
	for (let i = 1; ; i++) {
		const m = (await rows(1)).match(re);
		if (m)
			return Number(m[1]);
		if (Date.now() > end)
			throw new Error(`no ${mark} line: ${(await rows(1)).slice(-300)}`);
		if (i % 60 === 0)
			console.log(`progress ${mark}: ${(await rows(1)).slice(-120)} | ${watch ? (await guest(`tail -1 ${watch}`)).slice(0, 160) : ""}`);
		await sleep(1000);
	}
}
// Start an app in the background from tab 1 and wait for a window not in
// `old` whose title matches `re`: its key and title, timed.
async function launch(name, cmd, re, old) {
	await page.click("#tab-1");
	await page.click("#term-1 .xterm-screen");
	const t0 = Date.now();
	await page.keyboard.type(`${cmd} > /tmp/${name}.log 2>&1 &\n`);
	const h = await page.waitForFunction(([src, old]) => {
		const w = globalThis.fbsd.display()?.windows().find((x) => new RegExp(src).test(x.title) && !old.includes(x.key));
		return w ? { key: w.key, title: w.title } : null;
	}, [re.source, old], { timeout: WINDOW_MS, polling: 500 }).catch(async (e) => {
		throw new Error(`no ${name} window (${e.message.split("\n")[0]}): ${(await guest(`tail -5 /tmp/${name}.log`)).slice(0, 600)}`);
	});
	const w = await h.jsonValue();
	time(`${name} first window`, Date.now() - t0);
	return w;
}
const winSel = (key) => `#display [data-wland-window="${key}"]`;
const shot = (key) => page.locator(winSel(key)).screenshot();
async function install(name, pkgs) {
	const t0 = Date.now();
	const st = await shell(`${PKG} install ${pkgs} > /tmp/pkg-${name}.log 2>&1`, `pkg-${name}`, INSTALL_MS, `/tmp/pkg-${name}.log`);
	time(`install ${name}`, Date.now() - t0);
	if (st !== 0)
		throw new Error(`pkg install ${pkgs}: status ${st}: ${(await guest(`tail -8 /tmp/pkg-${name}.log`)).slice(0, 800)}`);
}
// Run one app's part; a failure is counted and the next part runs.
async function part(name, body) {
	try {
		await body();
	} catch (e) {
		fail(name, e?.stack ?? e);
		await page.screenshot({ path: `${shots}-${name}-failed.png` }).catch(() => {});
	}
}

const windows = [];
try {
	await page.goto(url);
	await page.waitForFunction(() => /booted in/.test(document.getElementById("status").textContent), null, { timeout: BOOT_MS });
	ok("boot");

	// The repository, into the guest's /var (the data disk).
	let t0 = Date.now();
	const r = await page.evaluate(async ([repo, tarUrl]) => {
		const b = new Uint8Array(await (await fetch(tarUrl)).arrayBuffer());
		const x = await globalThis.fbsd.kernel().exec("sh", ["-c",
		    `mkdir -p ${repo} ${repo}.conf && tar -xf - -C ${repo} && ` +
		    `printf 'wlapps: { url: "file://${repo}", signature_type: "none", enabled: yes }\\n' > ${repo}.conf/wlapps.conf && ` +
		    `du -sh ${repo}`], { input: b });
		return `${x.exitCode} ${x.stdout}${x.stderr}`;
	}, [REPO, tarUrl]);
	if (!/^0 /.test(r))
		throw new Error(`copying the repository: ${r}`);
	time("copy repository", Date.now() - t0);
	ok(`repository copied (${r.slice(2).trim()})`);

	await page.click("#tab-new");
	await page.waitForFunction(() => (document.querySelector("#term-1 .xterm-rows")?.textContent ?? "").includes("#"), null, { timeout: 90_000 });

	// pkg itself, from the repository: the image has only pkg(7), which
	// would fetch it from the network.
	t0 = Date.now();
	const st = await shell(`env REPOS_DIR=${REPO}.conf SIGNATURE_TYPE=none ASSUME_ALWAYS_YES=yes ` +
	    `pkg add ${REPO}/All/Hashed/pkg-[0-9]*.pkg > /tmp/pkg-pkg.log 2>&1`, "pkg-pkg", INSTALL_MS, "/tmp/pkg-pkg.log");
	if (st !== 0)
		throw new Error(`bootstrapping pkg: status ${st}: ${await guest("tail -5 /tmp/pkg-pkg.log")}`);
	time("install pkg", Date.now() - t0);
	ok("pkg bootstrapped");

	await part("foot", async () => {
		await install("foot", "foot dejavu");
		const w = await launch("foot", "foot", /foot/, windows);
		windows.push(w.key);
		ok(`foot window ("${w.title}")`);
		// A command typed into it runs, and the window shows it.
		await page.click("#tab-display");
		await page.click(winSel(w.key));
		await sleep(2000);
		const before = await shot(w.key);
		const t1 = Date.now();
		// wland sends the key's code (KeyboardEvent.code) and the
		// modifiers from their own key events, as a keyboard does, so
		// '>' is typed as Shift+Period (keyboard.type would send Period
		// with no Shift, which foot reads as '.').
		await page.keyboard.type("echo typed-in-foot ", { delay: 50 });
		await page.keyboard.press("Shift+Period");
		await page.keyboard.type(" /tmp/foot-typed\n", { delay: 50 });
		for (let i = 0; ; i++) {
			if (/typed-in-foot/.test(await guest("cat /tmp/foot-typed 2>/dev/null")))
				break;
			if (i > 120)
				throw new Error(`the typed command did not run: ${await guest("tail -5 /tmp/foot.log")}`);
			await sleep(500);
		}
		time("foot typed command ran", Date.now() - t1);
		await sleep(1000);
		if ((await shot(w.key)).equals(before))
			throw new Error("the window's pixels did not change with the typed text");
		await page.screenshot({ path: `${shots}-foot.png` });
		ok("foot typing");
	});

	// A user of the guest's own: adduser's defaultgroups puts it in video,
	// which reaches the relay by login.conf's WAYLAND_DISPLAY.
	await part("foot-user", async () => {
		const id = await guest(`printf '${USER}::::::wlapps test:::\\n' > /tmp/users && ` +
		    `adduser -q -f /tmp/users -w no && id -Gn ${USER}`);
		if (!/^0 [\s\S]*\bvideo\b/.test(id))
			throw new Error(`adduser's user is not in video: ${id}`);
		const w = await launch("foot-user", `su -l ${USER} -c foot`, /foot/, windows);
		windows.push(w.key);
		const ps = await guest(`pgrep -U ${USER} -x foot`);
		if (!/^0 \d+/.test(ps))
			throw new Error(`no foot of ${USER}'s: ${ps}`);
		ok(`foot window of a video member ("${w.title}")`);
	});

	await part("gtk3", async () => {
		await install("gtk3", "gtk3");
		const w = await launch("gtk3", "gtk3-demo", /./, windows);
		windows.push(w.key);
		await page.click("#tab-display");
		await sleep(3000);
		await page.screenshot({ path: `${shots}-gtk3.png` });
		ok(`gtk3-demo window ("${w.title}")`);
	});

	await part("x11", async () => {
		// Before xwayland-satellite the relay's X program (wlandr-x11)
		// fails and the relay refuses the client: xeyes fails, not hangs.
		await install("xeyes", "xeyes");
		const st0 = await shell("xeyes > /tmp/xeyes-before.log 2>&1", "xeyes-before", 120_000);
		if (st0 === 0)
			throw new Error("xeyes ran with no xwayland-satellite");
		console.log(`xeyes before satellite: status ${st0}: ${(await guest("tail -1 /tmp/xeyes-before.log")).slice(2).trim()}`);
		ok("X refused before satellite");
		const st = await shell("env -u DISPLAY xeyes > /tmp/xeyes-nodisplay.log 2>&1", "xeyes-nodisplay", 60_000);
		if (st === 0)
			throw new Error("xeyes with DISPLAY unset started");
		ok("no DISPLAY fails");
		// Installed now, with the relay as booted: the next client runs it.
		await install("x11", "xwayland-satellite");
		// foot and gtk3-demo closed first: showing the Display tab raises
		// the window that has or last had the keyboard (foot) over xeyes.
		await guest("pkill -x foot; pkill -x gtk3-demo; true");
		await page.waitForFunction(() => (globalThis.fbsd.display()?.windows() ?? []).length === 0,
		    null, { timeout: 30_000 }).catch(async () => {
			throw new Error(`foot or gtk3-demo still open: ${await guest("pgrep -lx 'foot|gtk3-demo'")}`);
		});
		const w = await launch("xeyes", "xeyes", /xeyes/, windows);
		windows.push(w.key);
		ok(`xeyes window ("${w.title}")`);
		// The eyes follow the pointer: two pointer positions inside the
		// eyes on the X window's own canvas (whose key is the window's;
		// the title bar above it is xwayland-satellite's), two frames.
		await page.click("#tab-display");
		const box = await page.locator(`${winSel(w.key)} canvas[data-wland="${w.key}"]`).boundingBox();
		if (!box)
			throw new Error("xeyes's canvas is not shown");
		await page.mouse.move(box.x + box.width / 4, box.y + box.height / 2);
		await sleep(3000);
		const a = await shot(w.key);
		await page.mouse.move(box.x + box.width * 3 / 4, box.y + box.height / 2);
		let moved = false;
		for (let i = 0; i < 20 && !moved; i++) {
			await sleep(500);
			moved = !(await shot(w.key)).equals(a);
		}
		if (!moved)
			throw new Error("the eyes did not follow the pointer");
		await page.screenshot({ path: `${shots}-xeyes.png` });
		ok("xeyes follows the pointer");
	});
} catch (e) {
	fail("wlapps", e?.stack ?? e);
	await page.screenshot({ path: `${shots}-failed.png` }).catch(() => {});
}
await browser.close();
tarServer.close();
console.log(failed ? `wlapps-browser: FAIL (${failed})` : "wlapps-browser: PASS");
process.exitCode = failed ? 1 : 0;
