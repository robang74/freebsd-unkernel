// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The page's Pause and resume in headless Chromium (scripts/test-session.sh
// serves the page and runs this): boot, a terminal tab with a shell
// variable, a file in /tmp from the console; closing asks (beforeunload)
// and staying offers Pause; Pause, a second tab (no data disk) leaves the
// record alone, reload: no question while paused, it resumes quietly, the
// file is there, the tab is back with its variable and its replayed output,
// the console shows its screen. Pause and Continue in place: a counter goes
// on and the record is deleted. A deploy whose build.json names another
// root image resumes on the record's. Then the cases that must boot cold
// and delete the record: a record whose image answers 404, one whose
// snapshot names another kernel build, and one saved before the data disk
// was written (continued by a key).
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
// The page's question on leaving: recorded, and stayed (`stay`) or left.
const dialogs = [];
let stay = false;
page.on("dialog", (d) => {
	dialogs.push(d.type());
	(stay ? d.dismiss() : d.accept()).catch(() => {});
});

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
const pageLines = (log) => log.split("\n").filter((l) => l.startsWith("[page]")).join(" | ");
const noticeText = () => page.evaluate(() => document.getElementById("notice").hidden ? "" : document.getElementById("notice-text").textContent);
async function pause(name) {
	await page.click("#suspend");
	await waitStatus(/^Paused/, page, 60_000);
	const m = await record();
	if (!m || !m.bytes)
		throw new Error(`${name}: no record after Pause (${await status()})`);
	if (!/^Paused/.test(await noticeText()))
		throw new Error(`${name}: no Paused notice: ${await noticeText()}`);
	return m;
}
// The largest cnt-N terminal n shows.
const count = async (n) => Math.max(0, ...[...(await rows(n)).matchAll(/cnt-(\d+)/g)].map((x) => Number(x[1])));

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

	// Typed into: leaving asks; staying offers Pause. (A reload from the
	// page: Playwright's page.close({ runBeforeUnload }) that is cancelled
	// leaves the page half closed, and its routes no longer apply.)
	stay = true;
	await page.evaluate(() => { setTimeout(() => location.reload()); });
	const offered = await page.waitForFunction(() => /Pause to save/.test(document.getElementById("notice-text").textContent) &&
	    !document.getElementById("notice").hidden, null, { timeout: 10_000 }).then(() => true, () => false);
	stay = false;
	if (page.isClosed() || !dialogs.includes("beforeunload") || !offered)
		throw new Error(`leave question: dialogs ${dialogs} closed ${page.isClosed()} offered ${offered}`);
	ok("leave question");
	await page.screenshot({ path: `${shots}-offer-light.png` });

	const m = await pause("pause");
	if (m.terminals.length !== 1 || m.terminals[0].n !== 1 || m.shown !== 1)
		fail("pause", `terminals ${JSON.stringify(m.terminals)} shown ${m.shown}`);
	else
		ok(`pause (${(m.bytes / 1048576).toFixed(1)} MiB, ${await status()})`);
	await page.screenshot({ path: `${shots}-paused-light.png` });
	await page.emulateMedia({ colorScheme: "dark" });
	await page.screenshot({ path: `${shots}-paused-dark.png` });
	await page.emulateMedia({ colorScheme: "light" });

	// Another tab has no data disk: it boots without it and keeps away from the record.
	const other = await ctx.newPage();
	await other.goto(url);
	await waitStatus(/booted in/, other);
	const otherNote = await other.evaluate(() => document.getElementById("klog-view").textContent);
	const still = await record();
	await other.close();
	if (still?.saved !== m.saved || !/Another tab has the data disk/.test(otherNote))
		fail("other tab", `record ${still?.saved} vs ${m.saved}; ${await status()}; ${pageLines(await klog())}`);
	else
		ok("other tab");

	// Paused, the session is saved: leaving asks nothing.
	dialogs.length = 0;
	await page.reload();
	if (dialogs.length)
		fail("paused no question", dialogs.join());
	else
		ok("paused no question");
	await waitStatus(/^Resumed in|booted in/);
	const st = await status();
	if (!/^Resumed in/.test(st))
		throw new Error(`booted instead of resuming: ${st}; ${await klog()}`);
	ok(`resume (${st})`);
	const quiet = await page.evaluate(() => document.getElementById("suspended").hidden && !document.getElementById("terms").hidden &&
	    document.getElementById("notice").hidden);
	if (quiet)
		ok("quiet resume");
	else
		fail("quiet resume", `card or notice shown: ${await noticeText()}`);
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

	// Pause and Continue in place: a counter stops while paused and goes on
	// after, nothing reloads, and the paused session's record is deleted.
	await typeIn(1, "i=0; while [ $i -lt 900 ]; do i=$((i+1)); echo cnt-$i; sleep 1; done\n");
	await waitRows(1, "cnt-3");
	await pause("pause in place");
	const c1 = await count(1);
	await page.waitForTimeout(3000);
	const c2 = await count(1);
	await page.click("#notice-action");
	await page.waitForFunction(() => !/^(Paused|Saving)/.test(document.getElementById("status").textContent), null, { timeout: 30_000 });
	await page.waitForTimeout(3000);
	const c3 = await count(1);
	const left = await record();
	if (c2 !== c1 || c3 <= c2 + 1 || left || await noticeText())
		fail("pause continue", `counts ${c1} ${c2} ${c3}, record ${left?.saved}, notice ${await noticeText()}`);
	else
		ok(`pause continue (${c1} ${c2} ${c3})`);
	await page.keyboard.press("Control+c");

	// A deploy with another image: the session resumes on the image it ran
	// on while the server has it, and is deleted, with a note naming both,
	// once that answers 404. build.json lists Minimal with its size (an
	// image of unknown size is not recorded), then under another name.
	const rootSize = await page.evaluate(async () => Number((await fetch("minimal.uzip", { method: "HEAD" })).headers.get("content-length")));
	const deploy = async (url) => {
		await page.unroute("**/build.json");
		await page.route("**/build.json", async (r) => {
			const res = await r.fetch();
			const b = res.ok ? await res.json().catch(() => ({})) : {};
			await r.fulfill({ status: 200, json: { ...b, distros: [{ name: "minimal", url, size: rootSize }] } });
		});
	};
	await deploy("minimal.uzip");
	await page.reload();
	await waitStatus(/^Resumed in|booted in/);
	const m5 = await pause("pause image");
	if (m5.root?.url !== "minimal.uzip" || m5.root?.size !== rootSize)
		fail("record root", JSON.stringify(m5.root));
	else
		ok("record root");
	await deploy("minimal-feedfacefeedface.uzip");
	await page.reload();
	await waitStatus(/^Resumed in|booted in/);
	if (!/^Resumed/.test(await status()))
		fail("other image resumes on its own", `${await status()}; ${(await klog()).split("\n").filter((l) => l.startsWith("[page]")).join(" | ")}`);
	else
		ok("other image resumes on its own");
	const m6 = await pause("pause image 2");
	await page.evaluate((m) => window.__idb.put({ meta: { ...m, root: { ...m.root, url: "minimal-00000000deadbeef.uzip" } } }), m6);
	await page.route("**/minimal-00000000deadbeef.uzip", (r) => r.fulfill({ status: 404, body: "" }));
	await deploy("minimal.uzip");
	await page.reload();
	await waitStatus(/^Resumed in|booted in/);
	if (/^Resumed/.test(await status()) || await record() || !/not resumed: .*image 00000000, which this site no longer has/.test(await klog()))
		fail("gone image boots cold", `${await status()}; ${(await klog()).split("\n").filter((l) => l.startsWith("[page]")).join(" | ")}`);
	else
		ok("gone image boots cold");
	await page.unroute("**/build.json");
	await page.unroute("**/minimal-00000000deadbeef.uzip");

	// Must fail: another kernel build (one hex digit of the snapshot's fingerprint changed).
	const m2 = await pause("pause 2");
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

	// Must fail: a data disk written after the save. Pause, keep the record
	// aside, continue with a key (the record goes), write the disk, put it back.
	await typeIn(0, "echo x\n");
	await pause("pause 3");
	await page.evaluate(async () => {
		window.__kept = { meta: await window.__idb.get("meta"), bytes: await window.__idb.get("bytes") };
	});
	await page.click("#tab-0");
	await page.keyboard.press("Enter");
	await page.waitForFunction(() => !/^(Paused|Saving)/.test(document.getElementById("status").textContent), null, { timeout: 30_000 });
	await page.waitForFunction(() => window.__idb.get("meta").then((m) => !m), null, { timeout: 10_000 })
	    .then(() => ok("key continues"), () => fail("key continues", "the record stayed"));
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
	await pause("pause 4");
	await page.route("**/kernel.wasm", (r) => r.abort());
	await page.reload();
	await waitStatus(/^Resume failed|^Resumed in|booted in|Boot failed/, page, 60_000).catch(async (e) => {
		throw new Error(`${e.message}: ${await status()}; ${pageLines(await klog())}; ${(await rows(0)).slice(-300)}`);
	});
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
