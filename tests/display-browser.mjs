// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The page's Display tab in headless Chromium (scripts/test-display.sh
// serves the page and runs this) at device scale 2: boot; copy the Wayland
// test client (tests/wlfixture.c: a window of four known colours, which
// prints the keys it gets and copies and pastes text) into the guest
// through the page's kernel handle (fbsd.kernel().exec, its bytes on
// stdin); run it from a terminal tab while typing there. The window must
// not take the keyboard: the typed text stays in the terminal and the
// Display tab is marked, not selected. A click on the tab gives the window
// the keyboard; it shows its CSS size with twice the canvas pixels and the
// fixture's colours (sampled from a screenshot of the window's element).
// The app's copy after a key there is on the page's clipboard, a paste
// there reaches the app, and a copy made with a terminal tab shown leaves
// the page's clipboard alone. The prefix moves the keyboard between a
// terminal and the display; a second window marks the tab and takes
// nothing until clicked; closing the windows from the page ends the
// clients with status 0. At 390 px a new window fills the Display panel.
// Then, with the listener off (?wayland=0), no tab appears and the client
// is refused (status 3).
//   node tests/display-browser.mjs URL SHOTS-PREFIX WLFIXTURE  (PW: playwright-core's directory)
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots, fixture] = process.argv.slice(2);
const BOOT_MS = 240_000;
// The device scale (wland's output follows devicePixelRatio).
const DPR = 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

// Each run in a context of its own: a fresh data disk (OPFS), device scale
// 2, and the clipboard open to the page (wland's bridge writes it; the
// test reads and sets it).
async function start(u) {
	const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: DPR, colorScheme: "light" });
	await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(u).origin });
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

// A fixture run from a terminal writes its lines to /tmp/wlN.log, read
// through the kernel handle (a hidden terminal's rows are not drawn).
const run = (n) => `/tmp/wlfixture 300 > /tmp/wl${n}.log; echo wlfixture-exit-$?\n`;
const log = (n) => page.evaluate(async (n) => {
	const x = await globalThis.fbsd.kernel().exec("cat", [`/tmp/wl${n}.log`]);
	return String(x.stdout);
}, n);
async function waitLog(n, re, timeout = 30_000) {
	const end = Date.now() + timeout;
	for (;;) {
		const m = (await log(n)).match(re);
		if (m)
			return m;
		if (Date.now() > end)
			throw new Error(`no ${re} from fixture ${n}: ${(await log(n)).slice(-300)}`);
		await sleep(500);
	}
}
// A new fixture window (not in `old`): its key.
const newWindow = (old, timeout = 60_000) => page.waitForFunction((old) => {
	const w = globalThis.fbsd.display()?.windows().find((x) => x.title === "wlfixture" && !old.includes(x.key));
	return w ? w.key : null;
}, [...old], { timeout }).then((h) => h.jsonValue());
const winSel = (key) => `#display [data-wland-window="${key}"]`;
// The window's element and the canvas it shows: CSS size, canvas pixels.
const geometry = (key) => page.evaluate((sel) => {
	const el = document.querySelector(sel);
	const c = el?.tagName === "CANVAS" ? el : el?.querySelector("canvas");
	const r = el?.getBoundingClientRect(), p = document.getElementById("display").getBoundingClientRect();
	return el && c && { w: r.width, h: r.height, x: r.x - p.x, y: r.y - p.y, cw: c.width, ch: c.height, pw: p.width, ph: p.height };
}, winSel(key));
// The window's quadrants at their centres, from a screenshot of its element.
async function quadrants(key) {
	const img = decodePng(await page.locator(winSel(key)).screenshot());
	const at = [[1, 1], [3, 1], [1, 3], [3, 3]].map(([x, y]) => img.at(Math.floor(x * img.w / 4), Math.floor(y * img.h / 4)));
	return { w: img.w, h: img.h, ok: at.every((v, j) => v === QUAD[j]), text: `${img.w}x${img.h} ${at.map(hex).join(" ")}` };
}
const clip = () => page.evaluate(() => navigator.clipboard.readText());
const setClip = (t) => page.evaluate((t) => navigator.clipboard.writeText(t), t);
const shownTab = () => page.evaluate(() => document.querySelector("[role=tab][aria-selected=true]")?.id ?? "");
const marked = () => page.$(".tab.new #tab-display").then((e) => !!e);

try {
	await start(url);
	ok("boot");
	ok("fixture copied");

	// Typing on while the window maps: the keys stay in the terminal.
	await page.keyboard.type(run(1));
	const typing = page.keyboard.type("echo typed-$((40+2))", { delay: 250 });
	const key1 = await newWindow([]).catch(async () => {
		throw new Error(`no window: ${(await rows(1)).slice(-300)}`);
	});
	await typing;
	await page.keyboard.type(" # after\n");
	await waitRows(1, "# after").catch(async () => {
		throw new Error(`the typed text is not in the terminal: keyboard in "${await focusIn()}", tab ${await shownTab()}, fixture: ${await log(1)}`);
	});
	await page.waitForSelector("#tab-display", { timeout: 10_000 });
	const label = await page.textContent("#tab-display");
	if (!/wlfixture/.test(label))
		throw new Error(`the Display tab's label: ${label}`);
	ok("display tab");
	if (/wlfixture: key/.test(await log(1)) || await focusIn() !== "term-1" || await shownTab() !== "tab-1")
		throw new Error(`a new window took the keyboard: in "${await focusIn()}", tab ${await shownTab()}, fixture: ${await log(1)}`);
	ok("no focus steal");
	if (!await marked())
		throw new Error("the Display tab is not marked");
	ok("display marked");

	// A click on the tab gives the display the keyboard, and the window has it.
	await page.click("#tab-display");
	if (await focusIn() !== "display" || await marked())
		throw new Error(`after a click on the Display tab: keyboard in "${await focusIn()}", marked ${await marked()}`);
	await page.keyboard.press("a");
	await waitLog(1, /wlfixture: key 30\b/);
	ok("click to display");

	// The fixture's frame at device scale 2: its CSS size, twice the
	// canvas pixels, the quadrants' colours.
	let got = "", g = null;
	for (let i = 0; i < 20; i++) {
		g = await geometry(key1);
		const q = await quadrants(key1);
		got = `${g?.w}x${g?.h} css, canvas ${g?.cw}x${g?.ch}, ${q.text}`;
		if (q.ok && q.w === SIZE[0] * DPR && q.h === SIZE[1] * DPR)
			break;
		await sleep(500);
	}
	const want = `${SIZE[0]}x${SIZE[1]} css, canvas ${SIZE[0] * DPR}x${SIZE[1] * DPR}, ${SIZE[0] * DPR}x${SIZE[1] * DPR} ${QUAD.map(hex).join(" ")}`;
	if (got !== want)
		throw new Error(`the window shows ${got}, not ${want}`);
	ok("pixels");
	ok("scale 2");
	await page.screenshot({ path: `${shots}-light.png` });
	await page.emulateMedia({ colorScheme: "dark" });
	await page.screenshot({ path: `${shots}-dark.png` });
	await page.emulateMedia({ colorScheme: "light" });

	// The app's copy, made on a key in the display, is on the page's clipboard.
	await setClip("page-before");
	await page.keyboard.press("c");
	const copied = (await waitLog(1, /wlfixture: copy (wlfixture-copy-\d+)/))[1];
	for (let i = 0; i < 20 && await clip() !== copied; i++)
		await sleep(500);
	if (await clip() !== copied)
		throw new Error(`the page's clipboard holds "${await clip()}", not "${copied}"; fixture: ${await log(1)}`);
	ok("copy to page");
	// A paste in the display gives the app the page's clipboard.
	await setClip("page-paste-42");
	const apple = await page.evaluate(() => document.querySelector(".kbd-prefix").textContent !== "Ctrl-A");
	await page.keyboard.press(apple ? "Meta+v" : "Control+v");
	await waitLog(1, /wlfixture: pasted page-paste-42\n/);
	ok("paste to app");
	// A copy the app makes with a terminal tab selected leaves the page's
	// clipboard alone (d: the fixture copies 2 s later).
	await page.keyboard.press("d");
	await prefix("1");
	if (await focusIn() !== "term-1" || await shownTab() !== "tab-1")
		throw new Error(`after the prefix and 1 the keyboard is in "${await focusIn()}"`);
	ok("prefix to terminal");
	await waitLog(1, /wlfixture: copy wlfixture-late-/);
	const sent = await waitLog(1, /wlfixture: sent wlfixture-late-/, 5000).then(() => "read", () => "not read");
	await sleep(1000);
	if (await clip() !== "page-paste-42")
		throw new Error(`a copy with a terminal shown reached the page: "${await clip()}"`);
	ok(`copy outside kept (the compositor ${sent} it)`);
	await prefix("w");
	if (await focusIn() !== "display" || await shownTab() !== "tab-display")
		throw new Error(`after the prefix and w the keyboard is in "${await focusIn()}"`);
	ok("prefix to display");

	// A second window, from tab 2: it marks the Display tab and takes no
	// keyboard; shown again, the display gives it to the first window; a
	// click on the second gives it to that one.
	await page.click("#tab-new");
	await waitRows(2, "#", 90_000);
	await page.keyboard.type(run(2));
	const key2 = await newWindow([key1]);
	if (!await marked() || await focusIn() !== "term-2")
		throw new Error(`the second window: marked ${await marked()}, keyboard in "${await focusIn()}"`);
	ok("new window marked");
	await prefix("w");
	await page.keyboard.press("b");
	await waitLog(1, /wlfixture: key 48\b/);
	const pt = await page.evaluate(([a, b]) => {
		const r = document.querySelector(b).getBoundingClientRect();
		for (const [fx, fy] of [[0.5, 0.5], [0.85, 0.85], [0.85, 0.15], [0.15, 0.85]]) {
			const x = r.x + fx * r.width, y = r.y + fy * r.height;
			if (document.elementFromPoint(x, y)?.closest("[data-wland-window]") === document.querySelector(b))
				return { x, y };
		}
		return null;
	}, [winSel(key1), winSel(key2)]);
	if (!pt)
		throw new Error("the second window is covered by the first");
	await page.mouse.click(pt.x, pt.y);
	await page.keyboard.press("e");
	await waitLog(2, /wlfixture: key 18\b/);
	if (/key 18\b/.test(await log(1)) || /key 48\b/.test(await log(2)))
		throw new Error(`keys went to the wrong window: 1: ${await log(1)} 2: ${await log(2)}`);
	ok("click focuses window");

	// Closed from the page: each client gets xdg_toplevel.close and exits 0.
	await page.evaluate(() => { for (const w of globalThis.fbsd.display().windows()) w.close(); });
	await prefix("2");
	await waitRows(2, "wlfixture-exit-0", 30_000);
	await prefix("1");
	await waitRows(1, "wlfixture-exit-0", 30_000).catch(async () => {
		throw new Error(`the client did not exit 0: ${(await rows(1)).slice(-300)}`);
	});
	await waitRows(1, "typed-42");
	ok("close");

	// Phone width: a new window is maximized to the Display panel.
	await page.setViewportSize({ width: 390, height: 844 });
	await page.keyboard.type(run(3));
	const key3 = await newWindow([key1, key2]);
	await page.click("#tab-display");
	let phone = "";
	for (let i = 0; i < 40; i++) {
		g = await geometry(key3);
		const q = await quadrants(key3);
		const shown = (await log(3)).match(/shown (\d+)x(\d+) scale (\d+)/g)?.at(-1) ?? "";
		phone = `window ${g?.x},${g?.y} ${g?.w}x${g?.h}, panel ${g?.pw}x${g?.ph}, canvas ${g?.cw}x${g?.ch}, ${q.text}; ${shown}`;
		if (g && g.x === 0 && g.y === 0 && Math.abs(g.w - g.pw) <= 1 && Math.abs(g.h - g.ph) <= 1 &&
		    g.cw === Math.round(g.w * DPR) && q.ok && shown === `shown ${Math.round(g.w)}x${Math.round(g.h)} scale ${DPR}`)
			break;
		phone += " (not yet)";
		await sleep(500);
	}
	if (/not yet/.test(phone))
		throw new Error(`at 390 px: ${phone}`);
	ok(`phone width (${phone})`);
	await page.screenshot({ path: `${shots}-phone-light.png` });
	await page.emulateMedia({ colorScheme: "dark" });
	await page.screenshot({ path: `${shots}-phone-dark.png` });
	await page.evaluate(() => { for (const w of globalThis.fbsd.display().windows()) w.close(); });
	await page.close();

	// The listener off: no tab, and the relay turns the client away.
	await start(`${url}&wayland=0`);
	await page.keyboard.type("/tmp/wlfixture 30; echo wlfixture-exit-$?\n");
	// The status line, not the echoed command (which has "wlfixture-exit-$?").
	await page.waitForFunction(() => /wlfixture-exit-\d/.test(document.querySelector("#term-1 .xterm-rows")?.textContent ?? ""),
	    null, { timeout: 60_000 });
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
