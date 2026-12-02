// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// A tab whose site was updated under it, in headless Chromium
// (scripts/test-site-update.sh serves the page and runs this): boot, then
// the served root image goes away (a deploy replaced it), then the guest
// reads blocks it had not read yet (in a terminal tab's shell started
// before). The guest gets EIO for them; the page
// must say the site was updated and offer a reload, and must not offer
// Pause (a session saved now could never resume: the next load boots the
// new deploy's files).
//   node tests/update-browser.mjs URL ROOT-FILE SHOTS-PREFIX  (PW: playwright-core's directory)
import { createRequire } from "node:module";
import { unlinkSync } from "node:fs";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, rootFile, shots] = process.argv.slice(2);
const BOOT_MS = 240_000;
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("pageerror", e.message));
page.on("console", (m) => m.type() === "error" && console.log("console", m.text()));
page.on("dialog", (d) => d.accept().catch(() => {}));

const status = () => page.evaluate(() => document.getElementById("status").textContent);
const klog = () => page.evaluate(() => document.getElementById("klog-view").textContent);
const noticeText = () => page.evaluate(() => document.getElementById("notice").hidden ? "" : document.getElementById("notice-text").textContent);
const waitRows = (n, text, timeout) =>
	page.waitForFunction(([n, t]) => (document.querySelector(`#term-${n} .xterm-rows`)?.textContent ?? "").includes(t), [n, text], { timeout });

try {
	await page.goto(url);
	await page.waitForFunction(() => /booted in/.test(document.getElementById("status").textContent), null, { timeout: BOOT_MS });
	await page.waitForFunction(() => !document.getElementById("suspend").disabled, null, { timeout: 10_000 });
	ok("boot");

	// A shell that runs before the image goes (the console has getty).
	await page.click("#tab-new");
	await waitRows(1, "#", 90_000);
	unlinkSync(rootFile);
	await page.keyboard.type("find /usr -type f -exec cat {} + > /dev/null 2>&1; echo read-done-$((40+2))\n");
	await waitRows(1, "read-done-42", 180_000);
	const log = await klog();
	if (!/\[host\] block: wda .*HTTP 404/.test(log))
		throw new Error(`no failed root read in the log: ${log.slice(-600)}`);
	ok("eio");

	const shown = await page.waitForFunction(() => !document.getElementById("notice").hidden &&
	    /site was updated/.test(document.getElementById("notice-text").textContent), null, { timeout: 15_000 })
	    .then(() => true, () => false);
	await page.screenshot({ path: `${shots}-banner-light.png` });
	if (!shown)
		fail("banner", `notice "${await noticeText()}", status "${await status()}"`);
	else {
		const label = await page.evaluate(() => document.getElementById("notice-action").hidden ? "" : document.getElementById("notice-action").textContent);
		if (label !== "Reload")
			fail("banner", `action "${label}"`);
		else
			ok("banner");
	}
	await page.emulateMedia({ colorScheme: "dark" });
	await page.screenshot({ path: `${shots}-banner-dark.png` });

	if (!(await page.evaluate(() => document.getElementById("suspend").disabled)))
		fail("no pause", "Pause is still offered");
	else
		ok("no pause");
} catch (e) {
	fail("run", e?.message ?? e);
	await page.screenshot({ path: `${shots}-fail.png` }).catch(() => {});
}
await browser.close();
console.log(failed ? `update-browser: FAIL (${failed})` : "update-browser: PASS");
process.exit(failed ? 1 : 0);
