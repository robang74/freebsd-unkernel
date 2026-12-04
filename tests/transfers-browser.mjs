// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Files from the host into the guest's ~/Downloads (web/src/transfers.ts,
// upload.ts) in headless Chromium (scripts/test-transfers.sh serves the page
// and runs this): boot; a file dropped on a terminal and one named
// "../../etc/passwd" land in /root/Downloads with their bytes (sha256), the
// hostile one as one plain name and nothing outside, and an earlier
// machine's cut-short temporary file is gone; the same name sent
// again with Send files... gets "(2)" and the first is kept; a pasted file,
// and pasted text that comes with a picture of itself (left to the terminal);
// names the guest took with a dangling symbolic link and with a directory
// are neither followed nor entered; a file larger than the free space of
// ~/Downloads (a 1 MiB tmpfs) fails with the reason and leaves nothing; the
// panel lists them, the failure in red.
// The other way (web/src/download.ts, the guest's `download`): the host
// commands are linked and first on a login shell's PATH; `download FILE`
// asks "Save NAME (SIZE)?" and Save gives the browser a download of the
// file's bytes under its name (exit 0); Discard exits 1 with a line; a
// non-root user's file saves too; a hostile name from kw-download itself
// (no size: a pipe) arrives as one plain name; a size over the cap is
// refused before any byte; the guest's `open` asks before a tab opens.
//   node tests/transfers-browser.mjs URL SHOTS-PREFIX  (PW: playwright-core's directory)
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots] = process.argv.slice(2);
const BOOT_MS = 240_000;
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };
const sha = (b) => createHash("sha256").update(b).digest("hex");

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("pageerror", e.message));
page.on("console", (m) => m.type() === "error" && console.log("console", m.text()));

const status = () => page.evaluate(() => document.getElementById("status").textContent);
// A shell script in the guest as root: its stdout (it must exit 0).
async function sh(script) {
	const r = await page.evaluate((s) => globalThis.fbsd.kernel().exec("sh", ["-c", s], { user: "root" }), script);
	if (r.exitCode !== 0)
		throw new Error(`guest: ${script.slice(0, 60)}: exit ${r.exitCode}: ${r.stderr}`);
	return r.stdout;
}
const guestSha = async (path) => (await sh(`sha256 -q '${path.replace(/'/g, `'\\''`)}'`)).trim();
// The finished transfers the panel lists, once none runs.
const recent = () => page.evaluate(() => document.querySelectorAll("#tr-recent li").length);
async function settled(n) {
	await page.waitForFunction((n) => document.querySelectorAll("#tr-recent li").length >= n &&
	    document.querySelectorAll("#tr-now li").length === 0, n, { timeout: 120_000 });
}
// Files as a drop (`type` "drop") on `sel`, or a paste ("paste") there: [{ name, b64 }], with `text` as text/plain.
function hand(type, sel, files, text) {
	return page.evaluate(([type, sel, files, text]) => {
		const dt = new DataTransfer();
		if (text)
			dt.setData("text/plain", text);
		for (const f of files)
			dt.items.add(new File([Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))], f.name));
		const target = document.querySelector(sel);
		if (type === "drop") {
			target.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
			return target.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
		}
		return target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
	}, [type, sel, files.map((f) => ({ name: f.name, b64: f.data.toString("base64") })), text]);
}

try {
	await page.goto(url);
	await page.waitForFunction(() => /booted in/.test(document.getElementById("status").textContent), null, { timeout: BOOT_MS });
	// kwtty answers once user space is up.
	for (let i = 0; ; i++) {
		const up = await page.evaluate(() => globalThis.fbsd.kernel()?.exec("true").then((r) => r.exitCode === 0, () => false));
		if (up)
			break;
		if (i > 60)
			throw new Error(`kwtty did not answer (${await status()})`);
		await page.waitForTimeout(1000);
	}
	// An upload cut short by an earlier machine: removed before the first.
	await sh("rm -rf /root/Downloads && mkdir /root/Downloads && echo cut > /root/Downloads/.upload.AbC123");
	ok("boot");

	// A drop on the console: a plain name, and a hostile one.
	const data = randomBytes(1536 * 1024), hostile = randomBytes(4000);
	const passwd = await guestSha("/etc/passwd");
	const dropped = await hand("drop", "#term-0", [{ name: "data.bin", data }, { name: "../../etc/passwd", data: hostile }]);
	await settled(1);
	if (dropped !== false)
		fail("drop", "the drop was not cancelled (the browser would open the file)");
	else if (await guestSha("/root/Downloads/data.bin") !== sha(data))
		fail("drop", "data.bin differs");
	else
		ok("drop");
	const names = (await sh("ls -A /root/Downloads")).split("\n").filter(Boolean);
	if (await guestSha("/etc/passwd") !== passwd || (await sh("test -e /root/etc && echo there || true")).trim())
		fail("hostile name", "a file outside ~/Downloads changed");
	else if (!names.includes(".._.._etc_passwd") || await guestSha("/root/Downloads/.._.._etc_passwd") !== sha(hostile))
		fail("hostile name", `in ~/Downloads: ${names.join(" | ")}`);
	else if (names.some((n) => n.startsWith(".upload.")))
		fail("hostile name", `a temporary file was left: ${names.join(" | ")}`);
	else
		ok("hostile name");

	// The same name again, from Send files...: a new name, the first kept.
	const again = randomBytes(2000);
	await page.setInputFiles("#tr-input", [{ name: "data.bin", mimeType: "application/octet-stream", buffer: again }]);
	await settled(2);
	if (await guestSha("/root/Downloads/data.bin") !== sha(data) || await guestSha("/root/Downloads/data (2).bin") !== sha(again))
		fail("no overwrite", (await sh("ls -A /root/Downloads")).replace(/\n/g, " | "));
	else
		ok("no overwrite");

	// Pasted into the terminal (xterm's textarea has the focus).
	const pasted = randomBytes(100);
	await hand("paste", "#term-0 textarea", [{ name: "pasted.txt", data: pasted }]);
	await settled(3);
	if (await guestSha("/root/Downloads/pasted.txt") !== sha(pasted))
		fail("paste", (await sh("ls -A /root/Downloads")).replace(/\n/g, " | "));
	else
		ok("paste");

	// A spreadsheet's copy: its text with a picture of itself. The text is
	// the terminal's; nothing is copied in.
	const cells = await hand("paste", "#term-0 textarea", [{ name: "image.png", data: randomBytes(50) }], "a\tb\n1\t2\n");
	await page.waitForTimeout(3000);
	if (cells === false || await recent() !== 3 || (await sh("ls -A /root/Downloads")).includes("image.png"))
		fail("text paste", `cancelled ${cells === false}, ${await recent()} recent`);
	else
		ok("text paste");

	// Names the guest took: a dangling symbolic link and a directory.
	await sh("ln -s /tmp/kw-target /root/Downloads/link.txt && mkdir /root/Downloads/dir.txt");
	const l = randomBytes(300), d = randomBytes(301);
	await hand("drop", "#term-0", [{ name: "link.txt", data: l }, { name: "dir.txt", data: d }]);
	await settled(4);
	const left = await sh("test -L /root/Downloads/link.txt && test ! -e /tmp/kw-target && ls -A /root/Downloads/dir.txt; echo end");
	if (left.trim() !== "end")
		fail("taken names", `followed or entered: ${left}`);
	else if (await guestSha("/root/Downloads/link (2).txt") !== sha(l) || await guestSha("/root/Downloads/dir (2).txt") !== sha(d))
		fail("taken names", (await sh("ls -A /root/Downloads")).replace(/\n/g, " | "));
	else
		ok("taken names");

	// No room: ~/Downloads on a 1 MiB tmpfs.
	await sh("mkdir -p /tmp/small && mount -t tmpfs -o size=1m tmpfs /tmp/small && mv /root/Downloads /root/Downloads.full && ln -s /tmp/small /root/Downloads");
	await page.setInputFiles("#tr-input", [{ name: "big.bin", mimeType: "application/octet-stream", buffer: randomBytes(3 << 20) }]);
	await settled(5);
	const err = await page.evaluate(() => document.querySelector("#tr-recent li .tr-error")?.textContent ?? "");
	const small = await sh("ls -A /tmp/small");
	if (!/not enough space/.test(err) || small.trim() !== "")
		fail("no room", `error "${err}", left: ${small}`);
	else
		ok("no room");

	await page.click("#transfers-open");
	await page.screenshot({ path: `${shots}-panel.png` });
	const shown = await recent();
	if (shown !== 5)
		fail("panel", `${shown} recent`);
	else
		ok("panel");
	await page.keyboard.press("Escape");

	// Save to host. The host commands are linked once kwtty answers, first
	// on a login shell's PATH (root's .profile sets its own).
	await page.waitForFunction(() => globalThis.fbsd.kernel()?.commands.has("kw-download"), null, { timeout: 120_000 });
	const where = (await sh("sh -lc 'command -v kw-download; command -v open'")).trim();
	if (where !== "/var/run/kw/bin/kw-download\n/var/run/kw/bin/open")
		fail("download path", where);
	else
		ok("download path");

	// A guest command (as `user`), not waited for: its result, later.
	const start = (script, user = "root") =>
		page.evaluate(([s, u]) => globalThis.fbsd.kernel().exec("sh", ["-lc", s], { user: u }), [script, user]);
	const question = async () => {
		await page.waitForSelector("#ask:not([hidden])", { timeout: 60_000 });
		return page.evaluate(() => document.querySelector("#ask p").textContent.trim());
	};
	// Save: the browser's download, its name and bytes.
	async function save() {
		const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.click("#ask-ok")]);
		return { name: dl.suggestedFilename(), data: await readFile(await dl.path()) };
	}

	await sh("dd if=/dev/random of=/root/out.bin bs=1k count=300 2>/dev/null");
	const outSha = await guestSha("/root/out.bin");
	let run = start("cd /root && download out.bin");
	let q = await question();
	let got = await save();
	let r = await run;
	if (!/\(300 KB\)\? out\.bin$/.test(q))
		fail("download", `asked: ${q}`);
	else if (got.name !== "out.bin" || sha(got.data) !== outSha)
		fail("download", `saved ${got.name}, ${got.data.length} bytes`);
	else if (r.exitCode !== 0)
		fail("download", `exit ${r.exitCode}: ${r.stderr}`);
	else
		ok("download");

	run = start("download /root/out.bin");
	await question();
	await page.click("#ask-no");
	r = await run;
	if (r.exitCode !== 1 || !/discarded/.test(r.stderr))
		fail("discard", `exit ${r.exitCode}: ${r.stderr}`);
	else
		ok("discard");

	await sh("pw useradd -n kwtest -m -s /bin/sh");
	run = start("cd && printf 'from kwtest\\n' > note.txt && download note.txt", "kwtest");
	q = await question();
	got = await save();
	r = await run;
	if (got.name !== "note.txt" || got.data.toString() !== "from kwtest\n" || r.exitCode !== 0)
		fail("download user", `${got.name}: ${JSON.stringify(got.data.toString())}, exit ${r.exitCode}: ${r.stderr}`);
	else
		ok("download user");

	// kw-download itself, from a pipe (no size), with a hostile name: "/",
	// an escape and a right-to-left override, as one plain name.
	run = start("jot 2000 | kw-download \"$(printf '../x\\033y\\342\\200\\256fdp.txt')\"");
	q = await question();
	got = await save();
	r = await run;
	const jot = await sh("jot 2000");
	if (/[/\u0000-\u001f\u202e]/.test(got.name) || !got.name.endsWith("x_y_fdp.txt") || /[\u001b\u202e]/.test(q))
		fail("download name", `saved ${JSON.stringify(got.name)}, asked ${JSON.stringify(q)}`);
	else if (got.data.toString() !== jot || r.exitCode !== 0)
		fail("download name", `${got.data.length} bytes, exit ${r.exitCode}: ${r.stderr}`);
	else
		ok("download name");

	// Over the cap: refused at once, nothing asked.
	r = await start("kw-download big.bin 99999999999 < /dev/null");
	const asking = await page.evaluate(() => !document.getElementById("ask").hidden);
	if (r.exitCode !== 1 || !/larger than/.test(r.stderr) || asking)
		fail("download cap", `exit ${r.exitCode}: ${r.stderr}, asking ${asking}`);
	else
		ok("download cap");

	// The guest's open: asks first; Cancel opens nothing.
	run = start("open https://example.com/x");
	q = await question();
	await page.click("#ask-no");
	r = await run;
	if (!q.includes("https://example.com/x") || r.exitCode !== 1 || ctx.pages().length !== 1)
		fail("open", `asked ${JSON.stringify(q)}, exit ${r.exitCode}: ${r.stderr}, ${ctx.pages().length} pages`);
	else
		ok("open");

	await page.click("#transfers-open");
	await page.screenshot({ path: `${shots}-saved.png` });
	const rows = await page.evaluate(() => [...document.querySelectorAll("#tr-recent li")].map((li) => li.textContent));
	// Newest first: the refused one, three saved and one discarded, the uploads.
	if (rows.length !== 10 || !/larger than/.test(rows[0]) || !/saved/.test(rows[1]) || !/discarded/.test(rows[3]))
		fail("saved panel", rows.join(" | "));
	else
		ok("saved panel");
} catch (e) {
	fail("transfers", e?.stack ?? e);
}
await browser.close();
console.log(failed ? `transfers-browser: FAIL (${failed})` : "transfers-browser: PASS");
process.exitCode = failed ? 1 : 0;
