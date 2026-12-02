// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The page's instant boot in headless Chromium (scripts/test-instant.sh
// serves the page with FBSD_INSTANT and runs this): a fresh profile starts
// from the shipped snapshot, its data disk made from the template, and its
// shell answers; Suspend and reload resume the saved session instead. Then
// the cases that must boot cold: a profile with other settings (2 GiB),
// and a build.json whose snapshot SHA-256 does not match the file.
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
	await a.page.screenshot({ path: `${shots}-instant-light.png` });
	await a.page.emulateMedia({ colorScheme: "dark" });
	await a.page.screenshot({ path: `${shots}-instant-dark.png` });
	await a.page.emulateMedia({ colorScheme: "light" });

	// A saved session wins over the shipped snapshot.
	await a.page.click("#suspend");
	await waitStatus(a.page, /^Suspended/, 60_000);
	await load(a.page, (q) => q.reload());
	const st2 = await status(a.page);
	if (/^Resumed in/.test(st2) && (await rows(a.page, 0)).includes("ok-42"))
		ok("saved session resumes");
	else
		fail("saved session resumes", `${st2}; ${await notes(a.page)}`);
	await a.ctx.close();

	// Other settings: a cold boot, and no word of the snapshot.
	const c = await fresh({ mem: 2048 });
	const csecs = await load(c.page);
	const st3 = await status(c.page);
	if (/booted in/.test(st3) && !/shipped snapshot/.test(await klog(c.page))) {
		console.log(`cold boot: ${csecs} s; ${st3}`);
		ok("other settings boot cold");
	} else
		fail("other settings boot cold", `${st3}; ${await notes(c.page)}`);
	await c.ctx.close();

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
