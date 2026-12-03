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
//   node tests/transfers-browser.mjs URL SHOTS-PREFIX  (PW: playwright-core's directory)
import { createHash, randomBytes } from "node:crypto";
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
} catch (e) {
	fail("transfers", e?.stack ?? e);
}
await browser.close();
console.log(failed ? `transfers-browser: FAIL (${failed})` : "transfers-browser: PASS");
process.exitCode = failed ? 1 : 0;
