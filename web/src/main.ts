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

// Relative to the page, so the site can live under a path (GitHub Pages).
const KERNEL = new URL("kernel.wasm", location.href);
const ROOT = new URL("minimal.uzip", location.href);
const MEMORY_MIB = 1024;
const DATA_DISK = "fbsd-kwdata";
// The browser keeps only the blocks written. A saved smaller disk grows to
// this size, and rc.d/kwdata grows its file system.
const DATA_DISK_SIZE = 8 * 1024 * 1024 * 1024;
const SHELL_PROMPT = "root@freebsd-unkernel:~ #";
const WISP = "wss://wisp.deglitch.com/";
const NET = new URLSearchParams(location.search).get("net") !== "0";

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
	resetButton.disabled = b || !diskOwned;
}

async function boot() {
	setBusy(true);
	term.reset();
	setStatus("Downloading");
	const t0 = performance.now();
	let owned = false;
	try {
		const platform = webPlatform(KERNEL);
		owned = await ownDataDisk();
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
			...(NET ? { net: { kind: "net" as const, backend: { kind: "wisp" as const, servers: WISP } } } : {}),
			cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
			memoryMiB: MEMORY_MIB,
			onProgress: (p) => setStatus(progressText(p)),
		});
	} catch (e) {
		setStatus("Boot failed", "err");
		term.write(`\r\n\x1b[31m${String(e)}\x1b[0m\r\n`);
		setBusy(false);
		return;
	}
	if (!owned)
		term.write("\x1b[33mAnother tab has the data disk: changes made here are not kept.\x1b[0m\r\n");

	const decoder = new TextDecoder();
	let seen = "";
	let answered = false;
	vm.onOutput((bytes) => {
		term.write(bytes);
		if (answered) return;
		seen = (seen + decoder.decode(bytes, { stream: true })).slice(-200);
		if (seen.includes(SHELL_PROMPT)) {
			answered = true;
			setStatus(`Multi-user${owned ? "" : " (another tab has the data disk: changes are not kept)"}, booted in ${((performance.now() - t0) / 1000).toFixed(1)} s`, "ok");
			term.focus();
		}
	});
	if (!inputHooked) {
		inputHooked = true;
		term.onData((d) => vm?.write(d));
	}
	setBusy(false);

	const r = await vm.exited;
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

rebootButton.addEventListener("click", () => {
	if (vm) vm.write("reboot\r");
	else void boot();
});

$("about-open").addEventListener("click", () => about.showModal());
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
	if (vm) {
		setStatus("Stopping");
		await vm.stop({ reason: "data disk reset" });
	}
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
