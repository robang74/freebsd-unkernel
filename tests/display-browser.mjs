// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The page's Display tab in headless Chromium (scripts/test-display.sh
// serves the page and runs this): boot; copy the Wayland test client
// (tests/wlfixture.c, a 64x48 window of four known colours) into the guest
// through the page's kernel handle (fbsd.kernel().exec, its bytes on
// stdin); run it from a terminal tab. Its window must show in the Display
// tab, which is selected, with the fixture's colours (sampled from a
// screenshot of the window's element); the keyboard is in the display;
// the prefix and 1 give it to the terminal (typing reaches the shell), the
// prefix and w back to the display; closing the window from the page ends
// the client with status 0. Then, with the listener off (?wayland=0), no
// tab appears and the client is refused (status 3).
//   node tests/display-browser.mjs URL SHOTS-PREFIX WLFIXTURE  (PW: playwright-core's directory)
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots, fixture] = process.argv.slice(2);
const BOOT_MS = 240_000;
// The fixture's quadrants (tests/wlfixture.c): top-left, top-right,
// bottom-left, bottom-right, as RGB.
const SIZE = [64, 48];
const QUAD = [0xff2040, 0x20ff40, 0x4020ff, 0xc0c0c0];
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };

// An 8-bit RGB or RGBA PNG (Playwright's screenshots): its size and pixels.
function decodePng(buf) {
	let pos = 8, w = 0, h = 0, bpp = 0;
	const idat = [];
	while (pos < buf.length) {
		const len = buf.readUInt32BE(pos);
		const type = buf.toString("latin1", pos + 4, pos + 8);
		const data = buf.subarray(pos + 8, pos + 8 + len);
		if (type === "IHDR") {
			w = data.readUInt32BE(0);
			h = data.readUInt32BE(4);
			if (data[8] !== 8 || data[12] !== 0 || (data[9] !== 2 && data[9] !== 6))
				throw new Error("an unexpected PNG format");
			bpp = data[9] === 6 ? 4 : 3;
		} else if (type === "IDAT")
			idat.push(data);
		pos += 12 + len;
	}
	const raw = inflateSync(Buffer.concat(idat));
	const stride = w * bpp;
	const out = Buffer.alloc(h * stride);
	for (let y = 0; y < h; y++) {
		const f = raw[y * (stride + 1)];
		for (let x = 0; x < stride; x++) {
			const r = raw[y * (stride + 1) + 1 + x];
			const a = x >= bpp ? out[y * stride + x - bpp] : 0;
			const b = y ? out[(y - 1) * stride + x] : 0;
			const c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0;
			let p = r;
			if (f === 1) p = r + a;
			else if (f === 2) p = r + b;
			else if (f === 3) p = r + ((a + b) >> 1);
			else if (f === 4) {
				const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c);
				p = r + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
			}
			out[y * stride + x] = p & 255;
		}
	}
	return { w, h, at: (x, y) => { const i = y * stride + x * bpp; return (out[i] << 16) | (out[i + 1] << 8) | out[i + 2]; } };
}
const hex = (v) => `#${v.toString(16).padStart(6, "0")}`;

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI"] });
let page;

const status = () => page.evaluate(() => document.getElementById("status").textContent);
const waitStatus = (re, timeout = BOOT_MS) =>
	page.waitForFunction((src) => new RegExp(src).test(document.getElementById("status").textContent), re.source, { timeout });
const rows = (n) => page.evaluate((n) => document.querySelector(`#term-${n} .xterm-rows`)?.textContent ?? "", n);
const waitRows = (n, text, timeout = 30_000) =>
	page.waitForFunction(([n, t]) => (document.querySelector(`#term-${n} .xterm-rows`)?.textContent ?? "").includes(t), [n, text], { timeout });
// Where the keyboard is: the id of the tab panel holding the focused element.
const focusIn = () => page.evaluate(() => document.activeElement?.closest("[role=tabpanel]")?.id ?? "");
// The page's prefix: Cmd-J where it takes the platform for Apple's, else Ctrl-A (keys.ts).
const prefix = async (key) => {
	const apple = await page.evaluate(() => document.querySelector(".kbd-prefix").textContent !== "Ctrl-A");
	await page.keyboard.press(apple ? "Meta+j" : "Control+a");
	await page.keyboard.press(key);
};

// Each run in a context of its own: a fresh data disk (OPFS).
async function start(u) {
	const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
	page = await ctx.newPage();
	page.on("pageerror", (e) => console.log("pageerror", e.message));
	page.on("console", (m) => m.type() === "error" && console.log("console", m.text()));
	page.on("dialog", (d) => d.accept().catch(() => {}));
	await page.goto(u);
	await waitStatus(/booted in/);
	// The fixture, to /tmp/wlfixture.
	const b64 = readFileSync(fixture).toString("base64");
	const r = await page.evaluate(async (b64) => {
		const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
		const x = await globalThis.fbsd.kernel().exec("sh", ["-c", "cat > /tmp/wlfixture && chmod 755 /tmp/wlfixture && echo copied"], { input: bytes });
		return `${x.exitCode} ${x.stdout}${x.stderr}`;
	}, b64);
	if (!/^0 copied/.test(r))
		throw new Error(`copying the fixture: ${r}`);
	// A shell in tab 1.
	await page.click("#tab-new");
	await waitRows(1, "#", 90_000);
}

try {
	await start(url);
	ok("boot");
	ok("fixture copied");

	await page.keyboard.type("/tmp/wlfixture 300; echo wlfixture-exit-$?\n");
	await page.waitForSelector("#tab-display[aria-selected=true]", { timeout: 60_000 }).catch(async () => {
		throw new Error(`no Display tab: ${(await rows(1)).slice(-300)}`);
	});
	const sel = await page.waitForFunction(() => {
		const w = globalThis.fbsd.display()?.windows().find((x) => x.title === "wlfixture");
		return w ? `#display [data-wland-window="${w.key}"]` : null;
	}, null, { timeout: 30_000 }).then((h) => h.jsonValue());
	const label = await page.textContent("#tab-display");
	if (!/wlfixture/.test(label))
		throw new Error(`the Display tab's label: ${label}`);
	ok("display tab");

	// The fixture's frame: its quadrants' colours, at their centres.
	let got = "";
	for (let i = 0; i < 20; i++) {
		const img = decodePng(await page.locator(sel).screenshot());
		const at = [[16, 12], [48, 12], [16, 36], [48, 36]].map(([x, y]) => img.at(Math.floor(x * img.w / SIZE[0]), Math.floor(y * img.h / SIZE[1])));
		got = `${img.w}x${img.h} ${at.map(hex).join(" ")}`;
		if (img.w === SIZE[0] && img.h === SIZE[1] && at.every((v, j) => v === QUAD[j]))
			break;
		await new Promise((r) => setTimeout(r, 500));
	}
	const want = `${SIZE[0]}x${SIZE[1]} ${QUAD.map(hex).join(" ")}`;
	if (got !== want)
		throw new Error(`the window shows ${got}, not ${want}`);
	ok("pixels");
	await page.screenshot({ path: `${shots}-light.png` });
	await page.emulateMedia({ colorScheme: "dark" });
	await page.screenshot({ path: `${shots}-dark.png` });
	await page.emulateMedia({ colorScheme: "light" });

	if (await focusIn() !== "display")
		throw new Error(`the keyboard is in "${await focusIn()}" with the Display tab shown`);
	ok("display focus");
	// The prefix over the display: 1 gives the keyboard to tty1.
	await prefix("1");
	if (await focusIn() !== "term-1" || await page.getAttribute("#tab-1", "aria-selected") !== "true")
		throw new Error(`after the prefix and 1 the keyboard is in "${await focusIn()}"`);
	// The fixture runs in the foreground: the tty echoes the line, and the
	// shell runs it once the fixture exits (below).
	await page.keyboard.type("echo typed-$((40+2))\n");
	await waitRows(1, "echo typed-$((40+2))");
	ok("prefix to terminal");
	await prefix("w");
	if (await focusIn() !== "display" || await page.getAttribute("#tab-display", "aria-selected") !== "true")
		throw new Error(`after the prefix and w the keyboard is in "${await focusIn()}"`);
	ok("prefix to display");

	// Closed from the page: the client gets xdg_toplevel.close and exits 0.
	await page.evaluate(() => globalThis.fbsd.display().windows().find((x) => x.title === "wlfixture").close());
	await waitRows(1, "wlfixture-exit-0", 30_000).catch(async () => {
		throw new Error(`the client did not exit 0: ${(await rows(1)).slice(-300)}`);
	});
	await waitRows(1, "typed-42");
	ok("close");
	await page.close();

	// The listener off: no tab, and the relay turns the client away.
	await start(`${url}&wayland=0`);
	await page.keyboard.type("/tmp/wlfixture 30; echo wlfixture-exit-$?\n");
	await waitRows(1, "wlfixture-exit-", 60_000);
	const out = await rows(1);
	if (!/wlfixture-exit-3/.test(out) || await page.$("#tab-display:not([hidden])"))
		throw new Error(`with ?wayland=0: ${out.slice(-200)}; tab ${!!(await page.$("#tab-display:not([hidden])"))}`);
	ok("no listener");
} catch (e) {
	fail("display", `${e?.stack ?? e}; status ${page && !page.isClosed() ? await status().catch(() => "?") : "?"}`);
	if (page && !page.isClosed())
		await page.screenshot({ path: `${shots}-failed.png` }).catch(() => {});
}
await browser.close();
console.log(failed ? `display-browser: FAIL (${failed})` : "display-browser: PASS");
process.exitCode = failed ? 1 : 0;
