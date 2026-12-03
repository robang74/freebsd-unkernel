// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The page's instant boot in headless Chromium (scripts/test-instant.sh
// serves the page with FBSD_INSTANT and runs this): a fresh profile starts
// from the shipped snapshot, its data disk made from the template, and its
// shell answers, with GPU acceleration on by default (the render node is
// there); Pause and reload resume the saved session instead. Through all
// of that the GL renderer (virgl.mjs, virgl.wasm) is not fetched; the
// first GL use (/tmp/kwgputest hold, put in the artifact) fetches it, and
// the snapshot made under Node runs a context on it. Then the cases that
// must boot cold: a profile with other settings (2 GiB, GPU acceleration
// off), and a build.json whose snapshot SHA-256 does not match the file.
//   node tests/instant-browser.mjs URL SHOTS-PREFIX  (PW: playwright-core's directory)
import { createRequire } from "node:module";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots] = process.argv.slice(2);
const BOOT_MS = 300_000;
const SETTINGS_KEY = "fbsd-unkernel-settings";
const INSTANT = /^Started from the shipped snapshot/;
const DONE = /^Started from the shipped snapshot|^Resumed in|booted in|failed/;
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI"] });

// A fresh profile (its own OPFS, IndexedDB and locks) with one page.
async function fresh(settings) {
	const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
	if (settings)
		await ctx.addInitScript(([k, v]) => localStorage.setItem(k, v), [SETTINGS_KEY, JSON.stringify(settings)]);
	const page = await ctx.newPage();
	page.on("pageerror", (e) => console.log("pageerror", e.message));
	page.on("console", (m) => m.type() === "error" && console.log("console", m.text()));
	return { ctx, page };
}
const status = (p) => p.evaluate(() => document.getElementById("status").textContent);
const waitStatus = (p, re, timeout = BOOT_MS) =>
	p.waitForFunction((src) => new RegExp(src).test(document.getElementById("status").textContent), re.source, { timeout });
const rows = (p, n) => p.evaluate((n) => document.querySelector(`#term-${n} .xterm-rows`)?.textContent ?? "", n);
const waitRows = (p, n, text, timeout = 30_000) =>
	p.waitForFunction(([n, t]) => (document.querySelector(`#term-${n} .xterm-rows`)?.textContent ?? "").includes(t), [n, text], { timeout });
const klog = (p) => p.evaluate(() => document.getElementById("klog-view").textContent);
const RENDERER = /\/virgl\.(mjs|wasm)(\?|$)/;
const notes = async (p) => (await klog(p)).split("\n").filter((l) => l.startsWith("[page]")).join(" | ");
// Load the page and wait for it to be up; the seconds from navigation.
async function load(p, how = (q) => q.goto(url)) {
	const t0 = Date.now();
	await how(p);
	await waitStatus(p, DONE);
	return ((Date.now() - t0) / 1000).toFixed(1);
}

try {
	// A first load of the default machine starts from the shipped snapshot.
	const a = await fresh();
	const fetched = [];
	a.page.on("request", (r) => RENDERER.test(r.url()) && fetched.push(r.url()));
	const secs = await load(a.page);
	const st = await status(a.page);
	if (!INSTANT.test(st))
		throw new Error(`no instant start: ${st}; ${await notes(a.page)}`);
	ok(`instant start (${secs} s; ${st})`);
	const log = await klog(a.page);
	if (/data disk: created from the template/.test(log))
		ok("template disk");
	else
		fail("template disk", "no \"created from the template\" line in the kernel log");
	if (/kwfirstrun failed/.test(log))
		console.log(`note: ${log.split("\n").find((l) => l.includes("kwfirstrun failed"))}`);
	await a.page.click("#tab-0");
	await a.page.keyboard.type("echo ok-$((6*7))\n");
	await waitRows(a.page, 0, "ok-42").then(() => ok("instant shell"), (e) => fail("instant shell", e.message));
	await a.page.keyboard.type("ls /dev/dri/renderD128 && echo gpu-$((6*7))\n");
	await waitRows(a.page, 0, "gpu-42").then(() => ok("GPU acceleration on by default"),
	    (e) => fail("GPU acceleration on by default", e.message));
	await a.page.screenshot({ path: `${shots}-instant-light.png` });
	await a.page.emulateMedia({ colorScheme: "dark" });
	await a.page.screenshot({ path: `${shots}-instant-dark.png` });
	await a.page.emulateMedia({ colorScheme: "light" });

	// A saved session wins over the shipped snapshot.
	await a.page.click("#suspend");
	await waitStatus(a.page, /^Paused/, 60_000);
	await load(a.page, (q) => q.reload());
	const st2 = await status(a.page);
	if (/^Resumed in/.test(st2) && (await rows(a.page, 0)).includes("ok-42"))
		ok("saved session resumes");
	else
		fail("saved session resumes", `${st2}; ${await notes(a.page)}`);
	if (fetched.length === 0)
		ok("renderer not fetched before GL use");
	else
		fail("renderer not fetched before GL use", fetched.join(" "));
	// The first GL use: a context that submits, on the page's renderer.
	await a.page.keyboard.type("/tmp/kwgputest hold > /tmp/hold.out 2>&1 &\n");
	const t1 = Date.now();
	while (fetched.length === 0 && Date.now() - t1 < 60_000)
		await new Promise((r) => setTimeout(r, 200));
	if (fetched.length > 0)
		ok("renderer fetched at GL use");
	else
		fail("renderer fetched at GL use", "no request for virgl.mjs in 60 s");
	await a.page.keyboard.type("for i in $(seq 60); do grep -q holding /tmp/hold.out && break; sleep 1; done; touch /tmp/hold.go; wait; grep -c ': ok' /tmp/hold.out; tail -1 /tmp/hold.out\n");
	await waitRows(a.page, 0, "kwgputest: PASS", 120_000).then(() => ok("GL on the restored snapshot"),
	    async (e) => fail("GL on the restored snapshot", `${e.message}; ${(await rows(a.page, 0)).slice(-300)}`));
	await a.ctx.close();

	// Other settings: a cold boot, and no word of the snapshot.
	for (const [what, settings] of [["other settings", { mem: 2048 }], ["GPU acceleration off", { gpu: false }]]) {
		const c = await fresh(settings);
		const csecs = await load(c.page);
		const st3 = await status(c.page);
		if (/booted in/.test(st3) && !/shipped snapshot/.test(await klog(c.page))) {
			console.log(`cold boot (${what}): ${csecs} s; ${st3}`);
			ok(`${what} boot cold`);
		} else
			fail(`${what} boot cold`, `${st3}; ${await notes(c.page)}`);
		await c.ctx.close();
	}

	// A snapshot whose SHA-256 is not build.json's is not restored.
	const d = await fresh();
	await d.page.route("**/build.json", async (route) => {
		const r = await route.fetch();
		const j = await r.json();
		j.instant.snapshot.sha256 = "0".repeat(64);
		await route.fulfill({ response: r, body: JSON.stringify(j), contentType: "application/json" });
	});
	await load(d.page);
	const st4 = await status(d.page);
	if (/booted in/.test(st4) && /shipped snapshot was not used: .*SHA-256/.test(await klog(d.page)))
		ok("wrong SHA-256 boots cold");
	else
		fail("wrong SHA-256 boots cold", `${st4}; ${await notes(d.page)}`);
	await d.ctx.close();
} catch (e) {
	fail("instant", e?.stack ?? e);
}
await browser.close();
console.log(failed ? `instant-browser: FAIL (${failed})` : "instant-browser: PASS");
process.exitCode = failed ? 1 : 0;
