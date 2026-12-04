// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The Desktop image on the page, in headless Chromium, on a fresh profile
// (scripts/test-desktop-browser.sh serves the page with a build.json whose
// desktop entry points here). The image comes from a second origin, a
// local server that answers as Vercel Blob does: 206 for a Range request,
// `access-control-allow-origin: *` and no `access-control-expose-headers`
// (so the page cannot read Content-Range), 405 for a preflight.
//   * ?distro=desktop boots the desktop image: kw-distro says so, its upper
//     is /data/distros/desktop, `pkg info foot` answers with no install,
//     and foot opens a window in the Display tab;
//   * the image is read lazily (a small part of it served), with no
//     preflight;
//   * eglinfo gets virgl on the X11 platform, through Xwayland, which
//     exits 5 s after its last client (taking its GPU context, which would
//     refuse the Pause below), and again from the Xwayland it starts anew;
//   * Pause and a reload resume it, and so does a reload without
//     ?distro=: a visitor who never chose an image follows the saved
//     session, and a Reboot in that tab stays on it;
//   * Settings' Minimal radio boots Minimal cold, with the data disk kept;
//     with Minimal chosen, a session paused on ?distro=desktop is not
//     resumed by a plain load, which says why;
//   * Settings' Desktop radio boots it again; an unknown ?distro= boots
//     Minimal with a warning.
//   node tests/desktop-browser.mjs URL SHOTS-PREFIX IMAGE PORT NAME
//   (PW: playwright-core's directory; NAME: the image's published name,
//   desktop-<sha16>.uzip; PART_SIZE: the image is published as parts of
//   that many bytes, desktop-<sha16>-<PART_SIZE>-<i>.part, as
//   deploy-pages.sh does; DELAY_MS: the second origin answers each request
//   that much later, as Blob's edge does; FOOT_ONLY=1: stop after the foot
//   window, for timing runs; RANGES_OUT=FILE: write the image ranges served
//   until then, "OFFSET LENGTH" per request in the order asked, to FILE;
//   AFTER_FOOT=CMD: then run CMD in the guest and time it, with the
//   requests served meanwhile)
import { createReadStream, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots, image, port, name] = process.argv.slice(2);
const BOOT_MS = 300_000;
const WINDOW_MS = 5 * 60_000;
let failed = 0;
const ok = (what) => console.log(`${what} ok`);
const fail = (what, why) => { failed++; console.log(`${what} FAILED: ${why}`); };
const time = (what, ms) => console.log(`time ${what} ${(ms / 1000).toFixed(1)} s`);

// The second origin: the image, or its parts.
const size = statSync(image).size;
const PART = Number(process.env.PART_SIZE ?? 0), DELAY = Number(process.env.DELAY_MS ?? 0);
const stem = `${name.replace(/\.[a-z]+$/, "")}-${PART}`;
const object = (path) => {
	if (!PART)
		return path === `/${name}` ? [0, size] : null;
	const m = /^\/(.+)-([0-9]+)\.part$/.exec(path);
	const at = m && m[1] === stem ? Number(m[2]) * PART : size;
	return at < size ? [at, Math.min(size, at + PART)] : null;
};
const served = { gets: 0, bytes: 0, preflights: 0, other: 0, inflight: 0, maxInflight: 0, sizes: new Map(), ranges: [] };
const blob = createServer(async (req, res) => {
	res.setHeader("access-control-allow-origin", "*");
	if (req.method === "OPTIONS") {
		served.preflights++;
		res.writeHead(405);
		res.end();
		return;
	}
	const obj = req.method === "GET" ? object(req.url) : null;
	if (!obj) {
		served.other++;
		res.writeHead(404);
		res.end();
		return;
	}
	const [base, osize] = obj;
	served.gets++;
	served.maxInflight = Math.max(served.maxInflight, ++served.inflight);
	res.on("close", () => served.inflight--);
	if (DELAY)
		await new Promise((r) => setTimeout(r, DELAY));
	res.setHeader("cache-control", "public, max-age=31536000, s-maxage=300");
	res.setHeader("etag", '"blob"');
	const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
	let start = 0, end = osize - 1;
	if (m) {
		start = Number(m[1]);
		end = m[2] ? Math.min(Number(m[2]), end) : end;
		if (start > end) {
			res.writeHead(416);
			res.end();
			return;
		}
		res.statusCode = 206;
		res.setHeader("content-range", `bytes ${start}-${end}/${osize}`);
	}
	res.setHeader("content-length", end - start + 1);
	served.bytes += end - start + 1;
	served.ranges.push(`${base + start} ${end - start + 1}`);
	const kib = Math.ceil((end - start + 1) / 1024);
	served.sizes.set(kib, (served.sizes.get(kib) ?? 0) + 1);
	createReadStream(image, { start: base + start, end: base + end }).pipe(res);
});
await new Promise((r) => blob.listen(Number(port), "127.0.0.1", r));

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("pageerror", e.message));
page.on("console", (m) => m.type() === "error" && console.log("console", m.text()));
page.on("dialog", (d) => d.accept().catch(() => {}));
await ctx.addInitScript(() => {
	globalThis.__meta = () => new Promise((resolve, reject) => {
		const r = indexedDB.open("fbsd-unkernel:session", 1);
		r.onupgradeneeded = () => r.result.createObjectStore("session");
		r.onerror = () => reject(r.error);
		r.onsuccess = () => {
			const g = r.result.transaction("session", "readonly").objectStore("session").get("meta");
			g.onsuccess = () => { r.result.close(); resolve(g.result ?? null); };
			g.onerror = () => reject(g.error);
		};
	});
});

const status = () => page.evaluate(() => document.getElementById("status").textContent);
const waitStatus = (re, timeout = BOOT_MS) =>
	page.waitForFunction((src) => new RegExp(src).test(document.getElementById("status").textContent), re.source, { timeout })
	    .catch(async (e) => {
		const now = await page.evaluate(() => `${document.getElementById("status").textContent}; notice: ` +
		    document.getElementById("notice-text")?.textContent).catch(() => "no page");
		throw new Error(`no status ${re} (${e.message.split("\n")[0]}): ${now}`);
	    });
const klog = () => page.evaluate(() => document.getElementById("klog-view").textContent);
const guest = (cmd) => page.evaluate(async (cmd) => {
	const x = await globalThis.fbsd.kernel().exec("sh", ["-c", cmd]);
	return `${x.exitCode} ${x.stdout}${x.stderr}`.trim();
}, cmd);
async function expectGuest(what, cmd, re) {
	const r = await guest(cmd);
	if (!re.test(r))
		throw new Error(`${what}: ${cmd}: ${r.slice(0, 400)}`);
	return r;
}
async function boot(to, what) {
	const t0 = Date.now();
	await page.goto(to);
	await waitStatus(/^Resumed in|booted in/);
	time(what, Date.now() - t0);
	return status();
}

class Stop {}
try {
	const desktop = `${url}${url.includes("?") ? "&" : "?"}distro=desktop`;
	const tBoot = Date.now();
	let st = await boot(desktop, "desktop cold boot");
	if (!/booted in/.test(st))
		throw new Error(`not a cold boot: ${st}`);
	await expectGuest("kw-distro", "cat /usr/lib/kw-distro", /^0 desktop$/);
	await expectGuest("upper", "test -d /data/distros/desktop && echo upper", /^0 upper$/);
	ok("desktop boot");
	await expectGuest("pkg info", "pkg info foot", /^0 foot-/);
	ok("pkg info foot");

	await page.click("#tab-new");
	await page.waitForFunction(() => (document.querySelector("#term-1 .xterm-rows")?.textContent ?? "").includes("#"), null, { timeout: 90_000 });
	await page.click("#term-1 .xterm-screen");
	const t0 = Date.now();
	await page.keyboard.type("foot > /tmp/foot.log 2>&1 &\n");
	const h = await page.waitForFunction(() => globalThis.fbsd.display()?.windows().find((x) => /foot/.test(x.title)) ?? null,
	    null, { timeout: WINDOW_MS, polling: 500 }).catch(async (e) => {
		throw new Error(`no foot window (${e.message.split("\n")[0]}): ${await guest("tail -5 /tmp/foot.log")}`);
	});
	const w = await h.jsonValue();
	time("foot first window", Date.now() - t0);
	time("desktop boot to foot window", Date.now() - tBoot);
	await page.screenshot({ path: `${shots}-foot.png` });
	ok(`foot window ("${w.title}")`);

	console.log(`served ${served.gets} GETs, ${(served.bytes / 1048576).toFixed(1)} MB of ${(size / 1048576).toFixed(0)} MB, ` +
	    `${served.preflights} preflights, ${served.other} other, at most ${served.maxInflight} at once`);
	if (process.env.RANGES_OUT)
		writeFileSync(process.env.RANGES_OUT, served.ranges.join("\n") + "\n");
	console.log(`request sizes (KiB x count): ${[...served.sizes].sort((a, b) => a[0] - b[0]).map(([k, n]) => `${k}x${n}`).join(" ")}`);
	if (served.preflights || served.other)
		throw new Error("the page sent a request Blob would refuse");
	if (served.bytes > size / 2)
		throw new Error("the image was not read lazily");
	ok("lazy reads, no preflight");
	if (process.env.AFTER_FOOT) {
		const [g, b] = [served.gets, served.bytes], t1 = Date.now();
		const r = await guest(process.env.AFTER_FOOT);
		if (!/^0( |$)/.test(r))
			throw new Error(`after foot: ${process.env.AFTER_FOOT}: ${r.slice(0, 400)}`);
		time("after foot", Date.now() - t1);
		console.log(`after foot served ${served.gets - g} GETs, ${((served.bytes - b) / 1048576).toFixed(1)} MiB`);
	}
	if (process.env.FOOT_ONLY)
		throw new Stop();

	// X through Xwayland, on virgl; Xwayland gone after its client, its
	// context too (the Pause below fails with it), and started again.
	for (const what of ["X11 GL client", "X11 GL client again"])
		await expectGuest(what, "eglinfo -B 2>&1 | awk '/^[^ ]+ platform:/ { x = /^X11/ } " +
		    "x && /renderer: virgl/ { n++ } END { print n + 0 }'; " +
		    "i=0; while pgrep -x Xwayland > /dev/null && [ $i -lt 100 ]; do sleep 0.2; i=$((i + 1)); done; " +
		    "pgrep -lx Xwayland; sysctl -n dev.kwgpu.0.files", /^0 [1-9]\d*\n0$/);
	// Satellite follows Xwayland out with status 0 and no panic (its
	// stderr and the relay's goes to syslog through daemon(8)).
	await expectGuest("satellite exits", "i=0; while pgrep -x xwayland-satellite > /dev/null && [ $i -lt 50 ]; do " +
	    "sleep 0.2; i=$((i + 1)); done; pgrep -lx xwayland-satellite; " +
	    "grep -hE 'xwayland-satellite(\\[[0-9]+\\]: .*panicked| exited \\(code [1-9])' /var/log/messages; echo done",
	    /^0 done$/);
	console.log(await guest("grep -h 'xwayland-satellite exited' /var/log/messages"));
	ok("X11 GL client, Xwayland exits with it");
	// Synced: a session that does not resume loses what only its memory held.
	await expectGuest("mark", "pkill -x foot; echo kept-on-desktop > /root/distro-mark && sync && echo synced", /^0 synced$/);
	await page.click("#suspend");
	await waitStatus(/^Paused/, 60_000);
	const m = await page.evaluate(() => globalThis.__meta());
	if (m?.distro !== "desktop")
		throw new Error(`the record's distro: ${JSON.stringify(m?.distro)}`);
	st = await boot(desktop, "desktop resume");
	if (!/^Resumed in/.test(st))
		throw new Error(`not resumed: ${st} | ${(await klog()).split("\n").filter((l) => l.startsWith("[page]")).join(" | ")}`);
	await expectGuest("kw-distro after resume", "cat /usr/lib/kw-distro", /^0 desktop$/);
	ok(`desktop resume (${st})`);

	// No image chosen: the plain URL follows the saved session.
	await page.click("#suspend");
	await waitStatus(/^Paused/, 60_000);
	st = await boot(url, "plain load of a desktop session");
	if (!/^Resumed in/.test(st))
		throw new Error(`not resumed: ${st} | ${(await klog()).split("\n").filter((l) => l.startsWith("[page]")).join(" | ")}`);
	await expectGuest("kw-distro after a plain load", "cat /usr/lib/kw-distro", /^0 desktop$/);
	ok(`plain load resumes desktop (${st})`);
	// A boot that does not read the session (Reboot after the guest's
	// reboot) stays on the image this tab followed.
	await page.click("#reboot");
	await waitStatus(/^Kernel exited/, 120_000);
	await page.click("#reboot");
	await waitStatus(/booted in/);
	await expectGuest("kw-distro after Reboot", "cat /usr/lib/kw-distro", /^0 desktop$/);
	ok("reboot stays on desktop");

	// An explicit choice wins: Minimal from Settings boots cold.
	await page.click("#settings-open");
	if (!await page.isChecked("#opt-distro-desktop"))
		throw new Error("Settings: Desktop is not shown as the running image");
	await page.check("#opt-distro-minimal");
	await page.click("#settings-apply");
	await waitStatus(/^(?![\s\S]*booted in)/, 60_000);
	await waitStatus(/booted in/);
	await expectGuest("kw-distro", "cat /usr/lib/kw-distro", /^0 minimal$/);
	// Each image has its own /root (kwdata): Desktop's is in its upper.
	await expectGuest("data disk kept", "cat /data/distros/desktop/root/distro-mark; test ! -e /root/distro-mark && echo apart",
	    /^0 kept-on-desktop\napart$/);
	await expectGuest("no foot on minimal", "pkg -N info foot 2>&1; command -v foot || echo nofoot", /nofoot/);
	ok("minimal boots cold, data disk kept");

	// With Minimal chosen, a session paused on ?distro=desktop is dropped
	// by a plain load, with the reason.
	await boot(desktop, "desktop cold boot over a minimal setting");
	await expectGuest("kw-distro", "cat /usr/lib/kw-distro", /^0 desktop$/);
	await page.click("#suspend");
	await waitStatus(/^Paused/, 60_000);
	st = await boot(url, "minimal setting after a desktop session");
	if (!/booted in/.test(st) || !/not resumed: .*Desktop/.test(await klog()) || await page.evaluate(() => globalThis.__meta()))
		throw new Error(`${st} | ${(await klog()).split("\n").filter((l) => l.startsWith("[page]")).join(" | ")}`);
	await expectGuest("kw-distro", "cat /usr/lib/kw-distro", /^0 minimal$/);
	ok("minimal setting drops a desktop session");

	await page.click("#settings-open");
	if (!await page.isChecked("#opt-distro-minimal") || await page.isDisabled("#opt-distro-desktop"))
		throw new Error("Settings: Minimal is not the choice, or Desktop is not offered");
	await page.check("#opt-distro-desktop");
	await page.click("#settings-apply");
	await waitStatus(/^(?![\s\S]*booted in)/, 60_000);
	await waitStatus(/booted in/);
	await expectGuest("kw-distro from Settings", "cat /usr/lib/kw-distro", /^0 desktop$/);
	ok("settings desktop");

	st = await boot(`${url}${url.includes("?") ? "&" : "?"}distro=nosuch`, "unknown distro");
	if (!/unknown distro "nosuch"/.test(await klog()))
		throw new Error(`no warning: ${(await klog()).split("\n").filter((l) => l.startsWith("[page]")).join(" | ")}`);
	await expectGuest("kw-distro", "cat /usr/lib/kw-distro", /^0 minimal$/);
	ok("unknown distro boots minimal");
} catch (e) {
	if (!(e instanceof Stop)) {
		fail("desktop", e?.stack ?? e);
		await page.screenshot({ path: `${shots}-failed.png` }).catch(() => {});
	}
}
await browser.close();
blob.close();
console.log(failed ? `desktop-browser: FAIL (${failed})` : "desktop-browser: PASS");
process.exitCode = failed ? 1 : 0;
