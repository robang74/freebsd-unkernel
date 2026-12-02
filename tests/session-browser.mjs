// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The page's Suspend and resume in headless Chromium (scripts/test-session.sh
// serves the page and runs this): boot, a terminal tab with a shell
// variable, a file in /tmp from the console, Suspend, a second tab (no data
// disk) leaves the record alone, reload: it resumes, the file is there, the
// tab is back with its variable and its replayed output, the console shows
// its screen. Then the cases that must boot cold and delete the record: a
// record whose snapshot names another kernel build, and one saved before
// the data disk was written.
//   node tests/session-browser.mjs URL SHOTS-PREFIX  (PW: playwright-core's directory)
import { createRequire } from "node:module";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots] = process.argv.slice(2);
const BOOT_MS = 240_000;
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("pageerror", e.message));
page.on("console", (m) => m.type() === "error" && console.log("console", m.text()));

const status = (p = page) => p.evaluate(() => document.getElementById("status").textContent);
const waitStatus = (re, p = page, timeout = BOOT_MS) =>
	p.waitForFunction((src) => new RegExp(src).test(document.getElementById("status").textContent), re.source, { timeout });
// What a terminal shows (xterm's DOM renderer: the visible rows).
const rows = (n) => page.evaluate((n) => document.querySelector(`#term-${n} .xterm-rows`)?.textContent ?? "", n);
const waitRows = (n, text, timeout = 30_000) =>
	page.waitForFunction(([n, t]) => (document.querySelector(`#term-${n} .xterm-rows`)?.textContent ?? "").includes(t), [n, text], { timeout });
const klog = () => page.evaluate(() => document.getElementById("klog-view").textContent);
async function typeIn(n, text) {
	await page.click(`#tab-${n}`);
	await page.keyboard.type(text);
}
// The record's database (session.ts), from the page: __idb.get(key) and
// __idb.put({ key: value }), each in a transaction of its own (one may not
// wait for anything but its requests).
await ctx.addInitScript(() => {
	const tx = (mode, fn) => new Promise((resolve, reject) => {
		const r = indexedDB.open("fbsd-unkernel:session", 1);
		r.onupgradeneeded = () => r.result.createObjectStore("session");
		r.onerror = () => reject(r.error);
		r.onsuccess = () => {
			const t = r.result.transaction("session", mode);
			const out = fn(t.objectStore("session"));
			t.oncomplete = () => { r.result.close(); resolve(out.result); };
			t.onerror = () => reject(t.error);
		};
	});
	window.__idb = {
		get: (k) => tx("readonly", (s) => s.get(k)),
		put: (o) => tx("readwrite", (s) => { for (const [k, v] of Object.entries(o)) s.put(v, k); return {}; }),
	};
});
const record = () => page.evaluate(() => window.__idb.get("meta").then((m) => m ?? null));
async function suspend(name) {
	await page.click("#suspend");
	await waitStatus(/^Suspended/, page, 60_000);
	const m = await record();
	if (!m || !m.bytes)
		throw new Error(`${name}: no record after Suspend (${await status()})`);
	return m;
}

try {
	await page.goto(url);
	await waitStatus(/booted in/);
	ok("boot");

	await page.click("#tab-new");
	await waitRows(1, "#", 90_000);
	await typeIn(1, "FOO=kept42; echo tab-$FOO\n");
	await waitRows(1, "tab-kept42");
	await typeIn(0, "echo filed > /tmp/part6; echo marker-$((6*7))\n");
	await waitRows(0, "marker-42");
	await page.click("#tab-1");
	ok("state set");

	const m = await suspend("suspend");
	if (m.terminals.length !== 1 || m.terminals[0].n !== 1 || m.shown !== 1)
		fail("suspend", `terminals ${JSON.stringify(m.terminals)} shown ${m.shown}`);
	else
		ok(`suspend (${(m.bytes / 1048576).toFixed(1)} MiB, ${await status()})`);
	await page.screenshot({ path: `${shots}-suspended-light.png` });
	await page.emulateMedia({ colorScheme: "dark" });
	await page.screenshot({ path: `${shots}-suspended-dark.png` });
	await page.emulateMedia({ colorScheme: "light" });

	// Another tab has no data disk: it boots without it and keeps away from the record.
	const other = await ctx.newPage();
	await other.goto(url);
	await waitStatus(/booted in/, other);
	const otherNote = await other.evaluate(() => document.getElementById("klog-view").textContent);
	const still = await record();
	await other.close();
	if (still?.saved !== m.saved || !/Another tab has the data disk/.test(otherNote))
		fail("other tab", `record ${still?.saved} vs ${m.saved}`);
	else
		ok("other tab");

	await page.reload();
	await waitStatus(/^Resumed in|booted in/);
	const st = await status();
	if (!/^Resumed in/.test(st))
		throw new Error(`booted instead of resuming: ${st}; ${await klog()}`);
	ok(`resume (${st})`);
	if (await record())
		fail("record deleted after resume", "still there");
	if (!(await rows(0)).includes("marker-42"))
		fail("console screen", JSON.stringify((await rows(0)).slice(-300)));
	else
		ok("console screen");
	await waitRows(1, "tab-kept42", 30_000).then(() => ok("tab replay"), (e) => fail("tab replay", e.message));
	await typeIn(1, "echo again-$FOO\n");
	await waitRows(1, "again-kept42").then(() => ok("tab variable"), (e) => fail("tab variable", e.message));
	await page.screenshot({ path: `${shots}-resumed-light.png` });
	await page.emulateMedia({ colorScheme: "dark" });
	await page.screenshot({ path: `${shots}-resumed-dark.png` });
	await page.emulateMedia({ colorScheme: "light" });
	await typeIn(0, "cat /tmp/part6\n");
	await waitRows(0, "filed").then(() => ok("tmp file"), (e) => fail("tmp file", e.message));

	// Must fail: another kernel build (one hex digit of the snapshot's fingerprint changed).
	const m2 = await suspend("suspend 2");
	const flipped = await page.evaluate(async (fp) => {
		const b = new Uint8Array(await (await window.__idb.get("bytes")).arrayBuffer());
		const head = new TextDecoder().decode(b.subarray(0, 65536));
		const at = head.indexOf(`"fingerprint":"${fp}"`);
		if (at < 0)
			return false;
		const i = at + 15;
		b[i] = b[i] === 0x30 ? 0x31 : 0x30;
		await window.__idb.put({ bytes: new Blob([b]) });
		return true;
	}, m2.fingerprint);
	if (!flipped)
		throw new Error("no fingerprint in the snapshot's header");
	await page.reload();
	await waitStatus(/^Resumed in|booted in/);
	if (/^Resumed/.test(await status()) || await record() || !/not resumed: .*another kernel build/.test(await klog()))
		fail("another build boots cold", `${await status()}; ${(await klog()).split("\n").filter((l) => l.startsWith("[page]")).join(" | ")}`);
	else
		ok("another build boots cold");

	// Must fail: a data disk written after the save. Suspend, keep the record
	// aside, resume in place (the record goes), write the disk, put it back.
	await typeIn(0, "echo x\n");
	await suspend("suspend 3");
	await page.evaluate(async () => {
		window.__kept = { meta: await window.__idb.get("meta"), bytes: await window.__idb.get("bytes") };
	});
	await page.click("#resume");
	await waitStatus(/^Resumed in/);
	await page.waitForFunction(() => document.getElementById("terms").hidden === false);
	await typeIn(0, "echo w > /root/part6-written; sync; echo synced-$((2*3))\n");
	await waitRows(0, "synced-6");
	await page.evaluate(() => window.__idb.put(window.__kept));
	await page.reload();
	await waitStatus(/^Resumed in|booted in/);
	if (/^Resumed/.test(await status()) || await record() || !/not resumed: .*written/.test(await klog()))
		fail("written disk boots cold", `${await status()}; ${(await klog()).split("\n").filter((l) => l.startsWith("[page]")).join(" | ")}`);
	else
		ok("written disk boots cold");

	// A resume that fails for another reason (here the kernel's download)
	// keeps the record, and Resume then works.
	await suspend("suspend 4");
	await page.route("**/kernel.wasm", (r) => r.abort());
	await page.reload();
	await waitStatus(/^Resume failed|^Resumed in|booted in|Boot failed/);
	const kept = await status() === "Resume failed" && await record();
	await page.unroute("**/kernel.wasm");
	if (!kept)
		fail("failed resume keeps the record", `${await status()}; record ${JSON.stringify(await record())?.slice(0, 80)}`);
	else {
		await page.click("#resume");
		await waitStatus(/^Resumed in|booted in/);
		if (/^Resumed in/.test(await status()))
			ok("failed resume keeps the record");
		else
			fail("failed resume keeps the record", await status());
	}
} catch (e) {
	fail("session", e?.stack ?? e);
}
await browser.close();
console.log(failed ? `session-browser: FAIL (${failed})` : "session-browser: PASS");
process.exitCode = failed ? 1 : 0;
