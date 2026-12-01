// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Boot the FreeBSD wasm kernel on unkernel's browser host and connect its
// console to a terminal. The root is the minimal distro image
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

import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { createKernelOn, type BootProgress, type KernelHandle } from "../../unkernel/js/core/instance.ts";
import { webPlatform } from "../../unkernel/js/web/platform.ts";
import { kwsparseHeader } from "../../unkernel/js/core/kwsparse.ts";
import { resetDataDisk } from "../../unkernel/js/web/disk.ts";
import { ConsoleRouter } from "../../unkernel/js/core/console.ts";
import { setupSystemPanel } from "./system-panel.ts";

// Relative to the page, so the site can live under a path (GitHub Pages).
const KERNEL = new URL("kernel.wasm", location.href);
const ROOT = new URL("minimal.uzip", location.href);
// The settings dialog's choices, kept in the browser and applied at the next
// boot; ?net=0 turns the network off for one load.
interface Settings { mem: number; net: boolean; keep: boolean }
const SETTINGS_KEY = "fbsd-unkernel-settings";
const MEMORY_CHOICES = [512, 1024, 2048, 3072];
function loadSettings(): Settings {
	const d: Settings = { mem: 1024, net: true, keep: true };
	try {
		const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Partial<Settings>;
		return {
			mem: MEMORY_CHOICES.includes(s.mem as number) ? (s.mem as number) : d.mem,
			net: typeof s.net === "boolean" ? s.net : d.net,
			keep: typeof s.keep === "boolean" ? s.keep : d.keep,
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
	dot.className = "dot" + (state === "idle" ? "" : " " + state);
}

const term = new Terminal({
	fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
	fontSize: 13,
	cursorBlink: true,
	convertEol: false,
	scrollback: 5000,
	theme: { background: "#0b0d10", foreground: "#e6e8eb", cursor: "#e5343a", selectionBackground: "#2a3140" },
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open($("term"));
fit.fit();
addEventListener("resize", () => fit.fit());
// The guest's console tty follows the terminal's size (programs get SIGWINCH).
term.onResize(({ cols, rows }) => vm?.resize(cols, rows));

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

let vm: KernelHandle | null = null;
// Each boot's number: output of a kernel stopped for a restart is dropped.
let bootGen = 0;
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
			term.write(text);
			if (answered) return;
			seen = (seen + text).slice(-200);
			if (seen.includes(SHELL_PROMPT)) {
				answered = true;
				setStatus(`Multi-user${unkept ? " (changes are not kept)" : ""}, booted in ${((performance.now() - t0) / 1000).toFixed(1)} s`, "ok");
				term.focus();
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
klogDialog.addEventListener("close", () => term.focus());
setupSystemPanel(() => vm, () => term.focus());

// Settings: shown with the current choices; "Save and reboot" keeps them
// and boots again with them (stopping the kernel, as a reset does).
const settingsDialog = $("settings") as HTMLDialogElement;
const setMem = $("set-mem") as HTMLSelectElement;
const setNet = $("set-net") as HTMLInputElement;
const setKeep = $("set-keep") as HTMLInputElement;
$("settings-open").addEventListener("click", () => {
	setMem.value = String(settings.mem);
	setNet.checked = settings.net;
	setKeep.checked = settings.keep;
	($("settings-apply") as HTMLButtonElement).disabled = busy;
	// Escape leaves returnValue as the last close set it.
	settingsDialog.returnValue = "";
	settingsDialog.showModal();
});
settingsDialog.addEventListener("close", async () => {
	term.focus();
	if (settingsDialog.returnValue !== "apply" || busy)
		return;
	settings = { mem: Number(setMem.value), net: setNet.checked, keep: setKeep.checked };
	saveSettings(settings);
	setBusy(true);
	await stopKernel("settings changed");
	void boot();
});
about.addEventListener("close", () => term.focus());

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
	$("term").hidden = true;
	$("unsupported").hidden = false;
	$("why").textContent = why;
	setStatus("Unsupported browser", "err");
} else {
	void boot();
}
