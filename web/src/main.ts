// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Boot the FreeBSD wasm kernel on unkernel's browser host and connect its
// console to a terminal, the first of the terminal tabs (terminals.ts; the
// others are shells over kwtty). The root is the minimal distro image
// (scripts/mkdistro.sh: UFS in geom_uzip), a read-only disk read lazily
// with HTTP range requests; the kernel boots multi-user through rc, and
// root is logged in on the console. The kernel runs in a Web Worker, which
// lets the second disk, the data disk, live in the origin private file
// system (OPFS: written through, no write cache): the guest's rc.d/kwdata
// formats it on first use and keeps /etc changes, /root, /home, /usr/local
// and /var on it, so they survive a reload. One tab at a time owns it;
// another tab boots without it, and nothing it changes is kept.
//
// The guest's network (kwnet0, DHCP) is unkernel's TCP/IP stack in the
// worker; its TCP connections leave through the project's Wisp relay
// (deploy/wisp), which accepts browsers only from this page's origin and
// limits what anyone can do through it. ?net=0 boots without a network.

import { createKernelOn, type BootProgress, type KernelHandle } from "../../unkernel/js/core/instance.ts";
import { webPlatform } from "../../unkernel/js/web/platform.ts";
import { kwsparseHeader } from "../../unkernel/js/core/kwsparse.ts";
import { resetDataDisk } from "../../unkernel/js/web/disk.ts";
import { ConsoleRouter } from "../../unkernel/js/core/console.ts";
import { setupSystemPanel } from "./system-panel.ts";
import { createTerminals } from "./terminals.ts";
import { APPLE, installShortcuts, PREFIX } from "./keys.ts";
import { setTheme, THEME_CHOICES, type ThemeChoice } from "./theme.ts";

// Relative to the page, so the site can live under a path (GitHub Pages).
const KERNEL = new URL("kernel.wasm", location.href);
const ROOT = new URL("minimal.uzip", location.href);
// The settings dialog's choices, kept in the browser and applied at the next
// boot, but for the theme, applied at once; ?net=0 turns the network off for
// one load. index.html reads the theme before the page draws.
interface Settings { mem: number; net: boolean; keep: boolean; theme: ThemeChoice }
const SETTINGS_KEY = "fbsd-unkernel-settings";
const MEMORY_CHOICES = [512, 1024, 2048, 3072];
function loadSettings(): Settings {
	const d: Settings = { mem: 1024, net: true, keep: true, theme: "system" };
	try {
		const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Partial<Settings>;
		return {
			mem: MEMORY_CHOICES.includes(s.mem as number) ? (s.mem as number) : d.mem,
			net: typeof s.net === "boolean" ? s.net : d.net,
			keep: typeof s.keep === "boolean" ? s.keep : d.keep,
			theme: THEME_CHOICES.includes(s.theme as ThemeChoice) ? (s.theme as ThemeChoice) : d.theme,
		};
	} catch {
		return d;
	}
}
function saveSettings(s: Settings) {
	try {
		localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
	} catch {
		/* Not kept: this load still uses them. */
	}
}
let settings = loadSettings();
setTheme(settings.theme);
const DATA_DISK = "fbsd-kwdata";
// The browser keeps only the blocks written. A saved smaller disk grows to
// this size, and rc.d/kwdata grows its file system.
const DATA_DISK_SIZE = 8 * 1024 * 1024 * 1024;
const SHELL_PROMPT = "root@freebsd-unkernel:~ #";
const WISP = "wss://wisp.deglitch.com/";
const NET_OFF = new URLSearchParams(location.search).get("net") === "0";

const $ = (id: string) => document.getElementById(id)!;
const dot = $("dot");
const rebootButton = $("reboot") as HTMLButtonElement;
const resetButton = $("reset") as HTMLButtonElement;
const about = $("about") as HTMLDialogElement;

function setStatus(text: string, state: "busy" | "ok" | "err" | "idle" = "busy") {
	$("status").textContent = text;
	// Narrow screens show only the dot.
	dot.parentElement!.title = text;
	dot.className = "dot" + (state === "idle" ? "" : " " + state);
}

let vm: KernelHandle | null = null;
// Each boot's number: output of a kernel stopped for a restart is dropped.
let bootGen = 0;

// User space runs from the first console output that is not the kernel's:
// the terminal tabs' sessions wait for it (then for kwtty, sessions.ts).
// Each boot has its own; kernelGone() rejects it.
function deferred() {
	let resolve!: () => void, reject!: (e: Error) => void;
	const promise = new Promise<void>((a, b) => { resolve = a; reject = b; });
	promise.catch(() => {});
	return { promise, resolve, reject };
}
let userSpace = deferred();

const terminals = createTerminals({
	stack: $("terms"),
	strip: $("tabs"),
	add: $("tab-new") as HTMLButtonElement,
	ready: async () => {
		await userSpace.promise;
		if (!vm)
			throw new Error("The kernel stopped");
		return vm;
	},
	alive: () => vm !== null,
	prefix: PREFIX,
});
installShortcuts(terminals, $("prefix"));
for (const e of document.querySelectorAll(".kbd-prefix"))
	e.textContent = PREFIX;
if (APPLE)
	$("prefix-note").textContent = "; Ctrl-A goes to the shell as it is";
// The console, tab 0.
const term = terminals.console;
// The guest's console tty follows the terminal's size (programs get SIGWINCH).
term.onResize(({ cols, rows }) => vm?.resize(cols, rows));

// The kernel stopped or is about to: its sessions go, and so does
// anything waiting to open one. The kernel stops only in boot() (its exit)
// and stopKernel(), which both call this.
function kernelGone() {
	userSpace.reject(new Error("The kernel stopped"));
	terminals.closeAll();
	terminals.update();
}

function supported(): string | null {
	const w = WebAssembly as unknown as Record<string, unknown>;
	if (typeof w.Suspending !== "function" || typeof w.promising !== "function")
		return "JSPI (WebAssembly.Suspending / promising) is missing.";
	return null;
}

function progressText(p: BootProgress): string {
	switch (p.stage) {
	case "compile": return "Compiling the kernel";
	case "compiled": return `Compiled in ${Math.round(p.ms)} ms`;
	case "memory": return "Allocating memory";
	case "instantiate": return "Starting";
	case "start": return "Booting";
	default: {
		const d = p as { loaded?: number; total?: number };
		if (d.loaded !== undefined && d.total)
			return `Downloading ${Math.round((100 * d.loaded) / d.total)}%`;
		return "Downloading";
	}
	}
}

// FreeBSD's serious kernel messages. The router's own (info.important) are
// Linux's, and its "WARNING:" matches harmless FreeBSD boot messages.
// A panic is not among them: the kernel holds the console then and writes
// it unstamped, so it is in the terminal anyway.
const KERNEL_IMPORTANT = /was killed:|out of swap|failed to reclaim memory/;
let inputHooked = false;

// Whether this tab owns the data disk. Once taken, the lock is held until
// the page goes away (the callback's promise never settles), so a reboot
// in the same tab keeps the disk; a tab that did not get it tries again
// at its next boot.
let diskOwned = false;
async function ownDataDisk(): Promise<boolean> {
	if (diskOwned || !navigator.locks?.request) return diskOwned;
	diskOwned = await new Promise<boolean>((resolve) => {
		navigator.locks.request(`kwdisk:${DATA_DISK}`, { ifAvailable: true }, (lock) => {
			resolve(lock !== null);
			return lock ? new Promise<void>(() => {}) : undefined;
		}).catch(() => resolve(false));
	});
	return diskOwned;
}

// One boot or reset at a time: both buttons follow this state.
let busy = false;
function setBusy(b: boolean) {
	busy = b;
	rebootButton.disabled = b;
	resetButton.disabled = b || !diskOwned || !settings.keep;
}

async function boot() {
	setBusy(true);
	userSpace = deferred();
	term.reset();
	setStatus("Downloading");
	const t0 = performance.now();
	const platform = webPlatform(KERNEL);
	const owned = settings.keep && await ownDataDisk();
	const unkept = !settings.keep ? "Changes are not kept (Settings)." :
	    !owned ? "Another tab has the data disk: changes made here are not kept." : "";
	if (unkept)
		term.write(`\x1b[33m${unkept}\x1b[0m\r\n`);

	// The kernel stamps its own lines; unkernel's router tells them from
	// user output. Kernel lines go to the log view with their stamps, and
	// to the terminal without them, as a FreeBSD console shows them; the
	// important ones (a process killed for memory) in red. The router is
	// given to the kernel at creation, so the first lines are not lost.
	let seen = "";
	let answered = false;
	klogClear();
	const gen = ++bootGen;
	const router = new ConsoleRouter({
		onKernelLine: (line) => {
			if (gen !== bootGen) return;
			klogAdd(line);
			const text = line.replace(/^\[[^\]]*\] /, "");
			term.write(KERNEL_IMPORTANT.test(text) ? `\x1b[31m${text}\x1b[0m\r\n` : `${text}\r\n`);
		},
		onUserOutput: (text) => {
			if (gen !== bootGen) return;
			userSpace.resolve();
			term.write(text);
			if (answered) return;
			seen = (seen + text).slice(-200);
			if (seen.includes(SHELL_PROMPT)) {
				answered = true;
				setStatus(`Multi-user${unkept ? " (changes are not kept)" : ""}, booted in ${((performance.now() - t0) / 1000).toFixed(1)} s`, "ok");
				terminals.focus();
			}
		},
	});
	try {
		vm = await createKernelOn(platform, {
			kernel: KERNEL,
			worker: true,
			disks: [
				{ kind: "http", url: ROOT.href, readOnly: true },
				...(owned ? [{
					kind: "data" as const, name: DATA_DISK, size: DATA_DISK_SIZE,
					template: kwsparseHeader(DATA_DISK_SIZE, 4096, []),
					backend: "opfs" as const,
				}] : []),
			],
			...(settings.net && !NET_OFF ? { net: { kind: "net" as const, backend: { kind: "wisp" as const, servers: WISP } } } : {}),
			cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
			memoryMiB: settings.mem,
			consoleSize: { cols: term.cols, rows: term.rows },
			onProgress: (p) => setStatus(progressText(p)),
			onOutput: (bytes) => router.write(bytes),
		});
	} catch (e) {
		setStatus("Boot failed", "err");
		term.write(`\r\n\x1b[31m${String(e)}\x1b[0m\r\n`);
		setBusy(false);
		return;
	}
	// A resize while the kernel downloaded and started is not lost.
	vm.resize(term.cols, term.rows);
	terminals.update();
	if (!inputHooked) {
		inputHooked = true;
		term.onData((d) => vm?.write(d));
	}
	setBusy(false);

	// A restart (settings, reset) stops this kernel and boots another; this
	// one's exit then reports nothing.
	const self = vm;
	const r = await self.exited;
	if (vm !== self)
		return;
	vm = null;
	kernelGone();
	setStatus(`Kernel exited: ${r.reason}`, r.code === 0 || r.kind === "halt" ? "idle" : "err");
	term.write(`\r\n\x1b[2m[kernel exited: ${r.reason}]\x1b[0m\r\n`);
}

// A deployed site names the exact sources of its kernel (build.json,
// scripts/deploy-pages.sh); the kernel contains GPL code (kwemu and parts
// of unkernel), so its source is linked from the page.
async function showSource() {
	try {
		const r = await fetch(new URL("build.json", location.href));
		if (!r.ok) return;
		const b = (await r.json()) as { kernel: string; kernelRepo: string; unkernel: string; unkernelRepo: string; site: string };
		const a = (href: string, text: string) => {
			const e = document.createElement("a");
			e.href = href;
			e.textContent = text;
			return e;
		};
		const el = $("source");
		el.append(" Source: ",
			a(`${b.kernelRepo}/tree/${b.kernel}`, `kernel ${b.kernel.slice(0, 12)}`), ", ",
			a(`${b.unkernelRepo}/tree/${b.unkernel}`, `unkernel ${b.unkernel.slice(0, 12)}`), ", ",
			a(b.site, "this page"), ".");
	} catch {
		/* No build.json: a development server. */
	}
}
void showSource();

// Stop the running kernel, if any, for a restart: its boot() reports
// nothing more (vm is no longer it).
async function stopKernel(reason: string) {
	const k = vm;
	if (!k)
		return;
	vm = null;
	bootGen++;
	kernelGone();
	setStatus("Stopping");
	try {
		await k.stop({ reason });
	} catch {
		/* Already exited. */
	}
}

rebootButton.addEventListener("click", () => {
	if (vm) vm.write("reboot\r");
	else void boot();
});

$("about-open").addEventListener("click", () => about.showModal());

// The More menu: under its button. An item closes it before it acts (the
// capture phase), and the System and Kernel log items (shown on narrow
// screens) press their top bar buttons.
const menu = $("menu");
menu.addEventListener("beforetoggle", (e) => {
	if ((e as Event & { newState?: string }).newState !== "open")
		return;
	const r = $("more").getBoundingClientRect();
	menu.style.top = `${r.bottom + 4}px`;
	menu.style.right = `${Math.max(4, document.documentElement.clientWidth - r.right)}px`;
});
menu.addEventListener("toggle", (e) => {
	if ((e as Event & { newState?: string }).newState === "closed" && !document.querySelector("dialog[open]"))
		terminals.focus();
});
menu.addEventListener("click", (e) => {
	const b = (e.target as Element).closest("button");
	if (!b || b.disabled)
		return;
	menu.hidePopover();
	if (b.dataset.click)
		$(b.dataset.click).click();
}, true);

// The kernel log: this boot's kernel messages, the last KLOG_MAX lines.
const KLOG_MAX = 5000;
const klogDialog = $("klog") as HTMLDialogElement;
const klogView = $("klog-view");
function klogClear() {
	klogView.textContent = "";
}
function klogAdd(line: string) {
	// Layout is read only while the log is shown.
	const follow = klogDialog.open &&
	    klogView.scrollTop + klogView.clientHeight >= klogView.scrollHeight - 4;
	klogView.append(line + "\n");
	while (klogView.childNodes.length > KLOG_MAX)
		klogView.firstChild!.remove();
	if (follow)
		klogView.scrollTop = klogView.scrollHeight;
}
$("klog-open").addEventListener("click", () => {
	klogDialog.showModal();
	klogView.scrollTop = klogView.scrollHeight;
});
klogDialog.addEventListener("close", () => terminals.focus());
setupSystemPanel(() => vm, () => terminals.focus());

// Settings: shown with the current choices; "Save and reboot" keeps them
// and boots again with them (stopping the kernel, as a reset does).
const settingsDialog = $("settings") as HTMLDialogElement;
const setMem = $("set-mem") as HTMLSelectElement;
const setNet = $("set-net") as HTMLInputElement;
const setKeep = $("set-keep") as HTMLInputElement;
const setThemeSel = $("set-theme") as HTMLSelectElement;
// Saved over what is stored, which another tab may have changed.
setThemeSel.addEventListener("change", () => {
	const theme = setThemeSel.value as ThemeChoice;
	settings = { ...settings, theme };
	saveSettings({ ...loadSettings(), theme });
	setTheme(theme);
});
$("settings-open").addEventListener("click", () => {
	setThemeSel.value = settings.theme;
	setMem.value = String(settings.mem);
	setNet.checked = settings.net;
	setKeep.checked = settings.keep;
	($("settings-apply") as HTMLButtonElement).disabled = busy;
	// Escape leaves returnValue as the last close set it.
	settingsDialog.returnValue = "";
	settingsDialog.showModal();
});
settingsDialog.addEventListener("close", async () => {
	terminals.focus();
	if (settingsDialog.returnValue !== "apply" || busy)
		return;
	settings = { mem: Number(setMem.value), net: setNet.checked, keep: setKeep.checked, theme: settings.theme };
	saveSettings(settings);
	setBusy(true);
	await stopKernel("settings changed");
	void boot();
});
about.addEventListener("close", () => terminals.focus());
// A click outside a dialog (on its backdrop) closes it, as Escape does
// (settings then keeps what was saved).
for (const d of document.querySelectorAll("dialog")) {
	d.addEventListener("click", (e) => {
		if (e.target !== d)
			return;
		const r = d.getBoundingClientRect();
		if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
			d.close();
	});
}

// Erase the data disk and boot on a blank one. Only the tab that owns the
// disk offers it. The kernel stops first; the worker closes the disk just
// after the exit, so removing it may need a moment.
resetButton.addEventListener("click", async () => {
	if (busy || !diskOwned)
		return;
	if (!confirm("Erase the data disk (your /etc changes, /root, /home, /usr/local and /var) and boot again?"))
		return;
	setBusy(true);
	await stopKernel("data disk reset");
	setStatus("Erasing the data disk");
	let error: unknown;
	for (let i = 0; i < 20; i++) {
		try {
			await resetDataDisk({ name: DATA_DISK, backend: "opfs" });
			error = undefined;
			break;
		} catch (e) {
			error = e;
			if ((e as Error)?.name !== "DiskInUseError")
				break;
			await new Promise((r) => setTimeout(r, 250));
		}
	}
	if (error !== undefined) {
		setStatus("Reset failed", "err");
		term.write(`\r\n\x1b[31mcould not erase the data disk: ${String(error)}\x1b[0m\r\n`);
		setBusy(false);
		return;
	}
	void boot();
});

const why = supported();
if (why) {
	$("terms").hidden = true;
	$("unsupported").hidden = false;
	$("why").textContent = why;
	setStatus("Unsupported browser", "err");
} else {
	void boot();
}
