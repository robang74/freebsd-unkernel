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
//
// Suspend (the top bar, the prefix and z, or by itself when the tab is
// hidden: Settings) saves the running machine in the browser and stops it
// (session.ts, autosuspend.ts); the next load, or Resume, restores it
// instead of booting: the console's screen as it was and the terminal tabs
// attached again to their sessions. Only the tab that has the data disk
// saves, resumes or deletes the saved session; any cold boot of that tab
// deletes it, since the boot writes the disk.

import { createKernelOn, type BootProgress, type KernelHandle } from "../../unkernel/js/core/instance.ts";
import { SnapshotCommitError, type KernelSnapshot } from "../../unkernel/js/core/snapshot.ts";
import { webPlatform } from "../../unkernel/js/web/platform.ts";
import { kwsparseHeader } from "../../unkernel/js/core/kwsparse.ts";
import { dataDiskInfo, resetDataDisk } from "../../unkernel/js/web/disk.ts";
import { ConsoleRouter } from "../../unkernel/js/core/console.ts";
import { setupSystemPanel } from "./system-panel.ts";
import { createTerminals } from "./terminals.ts";
import { APPLE, installShortcuts, PREFIX } from "./keys.ts";
import { setTheme, THEME_CHOICES, type ThemeChoice } from "./theme.ts";
import { clearSession, loadSession, resumePlan, saveSession, ScreenTail, sessionInfo, type SessionMeta } from "./session.ts";
import { AutoSuspend, AUTO_SUSPEND_DELAY_S, AUTO_SUSPEND_HOLD_MS, SuspendSaveError } from "./autosuspend.ts";
import { instantManifest, plainName, loadInstant, type BuildInfo } from "./instant.ts";

// A deployed site's build.json (scripts/deploy-pages.sh): its sources, the
// kernel's and the root's file names (named by content hash), and the
// shipped snapshot (instant.ts). A development server has none, or only
// the snapshot (FBSD_INSTANT).
// Never a cached one: each deploy replaces the hashed names it lists.
const buildInfo: Promise<BuildInfo | null> = fetch(new URL("build.json", location.href), { cache: "no-cache" })
    .then((r) => r.ok ? r.json() as Promise<BuildInfo> : null).catch(() => null);
// Relative to the page, so the site can live under a path (GitHub Pages).
async function images(): Promise<{ kernel: URL; root: URL }> {
	const f = (await buildInfo)?.files;
	return {
		kernel: new URL(plainName(f?.kernel) ?? "kernel.wasm", location.href),
		root: new URL(plainName(f?.root) ?? "minimal.uzip", location.href),
	};
}
// The settings dialog's choices, kept in the browser and applied at the next
// boot, but for the theme and suspending a hidden tab, applied at once;
// ?net=0 turns the network off for one load. index.html reads the theme
// before the page draws.
interface Settings { mem: number; net: boolean; keep: boolean; theme: ThemeChoice; auto: boolean }
const SETTINGS_KEY = "fbsd-unkernel-settings";
const MEMORY_CHOICES = [512, 1024, 2048, 3072];
function loadSettings(): Settings {
	const d: Settings = { mem: 1024, net: true, keep: true, theme: "system", auto: false };
	try {
		const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Partial<Settings>;
		return {
			mem: MEMORY_CHOICES.includes(s.mem as number) ? (s.mem as number) : d.mem,
			net: typeof s.net === "boolean" ? s.net : d.net,
			keep: typeof s.keep === "boolean" ? s.keep : d.keep,
			theme: THEME_CHOICES.includes(s.theme as ThemeChoice) ? (s.theme as ThemeChoice) : d.theme,
			auto: typeof s.auto === "boolean" ? s.auto : d.auto,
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
const suspendButton = $("suspend") as HTMLButtonElement;
const suspendedCard = $("suspended");
const about = $("about") as HTMLDialogElement;

type StatusState = "busy" | "ok" | "err" | "idle";
let statusNow: [string, StatusState] = ["", "idle"];
function setStatus(text: string, state: StatusState = "busy") {
	statusNow = [text, state];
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
// User space runs on this boot (its first output, or a resume).
let up = false;
// The running kernel has the data disk, and the network.
let bootOwned = false;
let bootNet = false;
// Worth keeping when the tab is hidden: typed into since it booted, or resumed.
let interacted = false;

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
installShortcuts(terminals, $("prefix"), { z: () => suspendButton.click() });
for (const e of document.querySelectorAll(".kbd-prefix"))
	e.textContent = PREFIX;
if (APPLE)
	$("prefix-note").textContent = "; Ctrl-A goes to the shell as it is";
// The console, tab 0. What it shows of the guest is kept for a Suspend.
const term = terminals.console;
const screen = new ScreenTail();
function conWrite(s: string) {
	screen.push(s);
	term.write(s);
}
// The guest's console tty follows the terminal's size (programs get SIGWINCH).
term.onResize(({ cols, rows }) => vm?.resize(cols, rows));

// The kernel stopped or is about to: its sessions go, and so does
// anything waiting to open one. Whatever sets vm to null calls this.
function kernelGone() {
	userSpace.reject(new Error("The kernel stopped"));
	terminals.closeAll();
	terminals.update();
}

// A line of the page's own on the console (yellow) and in the kernel log.
function pageNote(text: string) {
	conWrite(`\x1b[33m${text}\x1b[0m\r\n`);
	klogAdd(`[page] ${text}`);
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
// Console input held while the page runs a program in the guest first.
let inputHeld: string[] | null = null;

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

// One boot, reset or suspend at a time: the buttons follow this state.
let busy = false;
// A Suspend is saving, or holds the kernel at its snapshot point.
let saving = false;
function setBusy(b: boolean) {
	busy = b;
	updateButtons();
}
function updateButtons() {
	rebootButton.disabled = busy || saving;
	resetButton.disabled = busy || saving || !diskOwned || !settings.keep;
	suspendButton.disabled = busy || saving || !vm || !up || !bootOwned;
	suspendButton.title = vm && up && !bootOwned ?
	    "Suspend: only the tab that keeps changes on the data disk can save its session" :
	    "Suspend: save this session and stop";
}

// Boot, or with `resume` restore the saved session if it matches (a load,
// Resume); a cold boot of the data disk's owner deletes the saved session.
// `note` is shown first (why a session was not resumed).
async function boot(resume = false, note = "") {
	setBusy(true);
	showSuspended(null);
	userSpace = deferred();
	up = false;
	interacted = false;
	term.reset();
	screen.clear();
	klogClear();
	if (note)
		pageNote(note);
	setStatus("Downloading");
	const t0 = performance.now();
	const { kernel, root } = await images();
	const platform = webPlatform(kernel);
	const had = diskOwned;
	const owned = settings.keep && await ownDataDisk();
	const net = settings.net && !NET_OFF;
	// A tab that gets the disk only now (another tab let it go) looks at
	// the saved session as a load does, rather than deleting it unseen.
	if (diskOwned && !had)
		resume = true;
	let meta: SessionMeta | null = null;
	let snap: KernelSnapshot | null = null;
	if (diskOwned) {
		const saved = resume ? await sessionInfo().catch(() => null) : null;
		const plan = resumePlan(saved, { owned, memoryMiB: settings.mem, net });
		if (plan.resume) {
			meta = saved;
			snap = await loadSession().catch((e: unknown) => {
				pageNote(`The saved session could not be read (${(e as Error)?.message ?? e}); it was deleted.`);
				return null;
			});
		}
		if (!snap) {
			if (plan.discard)
				pageNote(`The saved session was not resumed: ${plan.discard}. It was deleted.`);
			meta = null;
			await clearSession().catch(() => {});
		}
	}
	// A load of the default machine whose data disk was never made starts
	// from the deploy's snapshot (instant.ts), on a disk made from the
	// snapshot's: a saved session wins, and a disk that exists fits no
	// shipped snapshot. Once the disk exists this is not tried again.
	let instant: Awaited<ReturnType<typeof loadInstant>> | null = null;
	const im = instantManifest(await buildInfo);
	if (resume && !snap && owned && im && net === im.net && settings.mem === im.memoryMiB &&
	    im.dataDiskSize === DATA_DISK_SIZE &&
	    !(await dataDiskInfo({ name: DATA_DISK, backend: "opfs" }).catch(() => ({ exists: true }))).exists) {
		setStatus("Downloading the snapshot");
		instant = await loadInstant(im, location.href).catch((e: unknown) => {
			pageNote(`The shipped snapshot was not used: ${(e as Error)?.message ?? e}.`);
			return null;
		});
	}
	const unkept = !settings.keep ? "Changes are not kept (Settings)." :
	    !owned ? "Another tab has the data disk: changes made here are not kept." : "";
	if (unkept)
		pageNote(unkept);
	if (meta)
		conWrite(meta.screen);
	else if (instant)
		conWrite(im!.screen);

	// The kernel stamps its own lines; unkernel's router tells them from
	// user output. Kernel lines go to the log view with their stamps, and
	// to the terminal without them, as a FreeBSD console shows them; the
	// important ones (a process killed for memory) in red. The router is
	// given to the kernel at creation, so the first lines are not lost.
	let seen = "";
	let answered = false;
	const gen = ++bootGen;
	const router = new ConsoleRouter({
		onKernelLine: (line) => {
			if (gen !== bootGen) return;
			klogAdd(line);
			const text = line.replace(/^\[[^\]]*\] /, "");
			conWrite(KERNEL_IMPORTANT.test(text) ? `\x1b[31m${text}\x1b[0m\r\n` : `${text}\r\n`);
		},
		onUserOutput: (text) => {
			if (gen !== bootGen) return;
			userSpace.resolve();
			conWrite(text);
			if (!up) {
				up = true;
				updateButtons();
				auto.update();
			}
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
			kernel,
			worker: true,
			disks: [
				{ kind: "http", url: root.href, readOnly: true },
				...(owned ? [{
					kind: "data" as const, name: DATA_DISK, size: DATA_DISK_SIZE,
					template: instant?.template ?? kwsparseHeader(DATA_DISK_SIZE, 4096, []),
					backend: "opfs" as const,
				}] : []),
			],
			...(net ? { net: { kind: "net" as const, backend: { kind: "wisp" as const, servers: WISP } } } : {}),
			...(snap ? { restore: snap, transferRestore: true } : {}),
			// The snapshot's disk records are Node's: the disks are the
			// ones build.json names, so they are taken on the page's word.
			...(instant ? { restore: instant.snap, transferRestore: true, adoptDisks: true } : {}),
			cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
			memoryMiB: settings.mem,
			consoleSize: { cols: term.cols, rows: term.rows },
			onProgress: (p) => setStatus(progressText(p)),
			onOutput: (bytes) => router.write(bytes),
			log: (m) => { if (gen === bootGen) klogAdd(m); },
		});
	} catch (e) {
		const why = (e as Error)?.message ?? String(e);
		if (instant && /\bsnapshot: /.test(why)) {
			// Refused (another kernel build, another machine): boot cold,
			// on a blank disk rather than the one made from the template,
			// whose /etc (hostid) every such visitor would share.
			const left = await eraseDataDisk();
			void boot(false, `The shipped snapshot was not used: ${why}.` +
			    (left === undefined ? "" : ` Its data disk could not be erased: ${String(left)}`));
			return;
		}
		if (meta && /\bsnapshot: /.test(why)) {
			// The SDK refused it (another kernel build, a data disk written
			// since): it can never resume, so boot cold.
			await clearSession().catch(() => {});
			void boot(false, `The saved session was not resumed: ${why}. It was deleted.`);
			return;
		}
		if (meta) {
			// Anything else (a failed download, no memory) may pass: keep it.
			pageNote(`The saved session could not be resumed: ${why}`);
			showSuspended(meta);
			setStatus("Resume failed", "err");
			setBusy(false);
			return;
		}
		setStatus("Boot failed", "err");
		conWrite(`\r\n\x1b[31m${String(e)}\x1b[0m\r\n`);
		setBusy(false);
		return;
	}
	bootOwned = owned;
	bootNet = net;
	// A resize while the kernel downloaded and started is not lost.
	vm.resize(term.cols, term.rows);
	terminals.update();
	if (!inputHooked) {
		inputHooked = true;
		term.onData((d) => {
			if (inputHeld)
				inputHeld.push(d);
			else
				vm?.write(d);
		});
	}
	if (instant) {
		// Every visitor's machine would have the deploy's hostuuid and
		// hostid: kwfirstrun makes new ones before input passes on.
		answered = true;
		setStatus("Starting from the shipped snapshot");
		inputHeld = [];
		const k = vm;
		const r = await k.exec("/usr/libexec/kwfirstrun", [], { signal: AbortSignal.timeout(30_000) }).then(
		    (x) => x.exitCode === 0 ? "" : `exit ${x.exitCode}: ${String(x.stderr).trim()}`,
		    (x: unknown) => (x as Error)?.message ?? String(x));
		if (r)
			pageNote(`kwfirstrun failed (${r}): this machine has the shipped snapshot's hostuuid and hostid until it boots cold.`);
		const typed = inputHeld;
		inputHeld = null;
		for (const d of typed)
			k.write(d);
		up = true;
		userSpace.resolve();
		const secs = ((performance.now() - t0) / 1000).toFixed(1);
		klogAdd(`[page] started from the shipped snapshot in ${secs} s`);
		setStatus(`Started from the shipped snapshot in ${secs} s`, "ok");
		terminals.focus();
	}
	if (meta) {
		// The guest's first write makes the record stale: it goes now.
		void clearSession(meta.saved).catch(() => {});
		answered = true;
		up = true;
		interacted = true;
		userSpace.resolve();
		terminals.reattach(meta.terminals, meta.shown);
		// A session saved after a failed kwfirstrun still has the
		// deploy's hostuuid and hostid, and the template's marker.
		const k = vm;
		void k.exec("sh", ["-c", "[ ! -e /var/db/kwfirstrun.pending ] || exec /usr/libexec/kwfirstrun"],
		    { signal: AbortSignal.timeout(30_000) }).then(
		    (x) => x.exitCode === 0 || pageNote(`kwfirstrun failed again (exit ${x.exitCode}): ` +
			"this machine has the shipped snapshot's hostuuid and hostid until it boots cold."),
		    () => undefined);
		setStatus(`Resumed in ${((performance.now() - t0) / 1000).toFixed(1)} s`, "ok");
		terminals.focus();
	}
	setBusy(false);
	if (meta || instant)
		auto.update();

	// A restart (settings, reset) stops this kernel and boots another, and a
	// Suspend stops it at its snapshot; this one's exit then reports nothing.
	const self = vm;
	const r = await self.exited;
	if (saving)
		await suspendDone;
	if (vm !== self)
		return;
	vm = null;
	kernelGone();
	setStatus(`Kernel exited: ${r.reason}`, r.code === 0 || r.kind === "halt" ? "idle" : "err");
	conWrite(`\r\n\x1b[2m[kernel exited: ${r.reason}]\x1b[0m\r\n`);
}

// Suspend: the kernel parks, the session is stored (session.ts) while it
// waits at its snapshot point, and it stops only once that committed. With
// `hold` (a hidden tab) it waits there instead, resolving "held", until
// continueHeld() lets it go on or the hold becomes a stop. A refusal (a
// stopped process, I/O in flight) or a failed save leaves it running.
let suspendDone: Promise<void> = Promise.resolve();
let release: ((how: "stop" | "continue") => void) | null = null;
// The held session's record (SessionMeta.saved).
let heldSaved = 0;
function suspend(hold: boolean): Promise<"held" | "stopped"> {
	const k = vm;
	if (!k || !up || !bootOwned || busy || saving)
		return Promise.reject(new Error("the system is not running here"));
	saving = true;
	updateButtons();
	const before = statusNow;
	const t0 = performance.now();
	let meta: SessionMeta | null = null;
	let goOn = false;
	let exited = false;
	void k.exited.then(() => { exited = true; });
	setStatus(hold ? "Suspending in the background" : "Suspending");
	let held!: () => void;
	const heldP = new Promise<"held">((r) => { held = () => r("held"); });
	const p = k.snapshot({
		commit: async (snap, signal) => {
			meta = await saveSession(snap, { net: bootNet, screen: screen.text(), terminals: terminals.saved(), shown: terminals.current() }, signal);
			// Given up after it was stored (the commit's timeout): the
			// machine runs on past it, so it must not resume.
			if (signal.aborted)
				await clearSession(meta.saved);
		},
		...(hold ? {
			hold: (_snap: KernelSnapshot, signal: AbortSignal) => new Promise<"stop" | "continue">((res) => {
				heldSaved = meta!.saved;
				release = (how) => { goOn = how === "continue"; release = null; res(how); };
				signal.addEventListener("abort", () => release?.("stop"), { once: true });
				setStatus("Suspended in the background", "idle");
				held();
			}),
		} : {}),
	});
	const done = p.then(() => {
		saving = false;
		release = null;
		if (goOn && !exited) {
			// Shown again: it went on (continueHeld() deleted the record).
			setStatus(...before);
			updateButtons();
			return "stopped" as const;
		}
		if (vm === k) {
			vm = null;
			bootGen++;
			kernelGone();
		}
		showSuspended(meta, (performance.now() - t0) / 1000);
		auto.heldEnded();
		return "stopped" as const;
	}, async (e: unknown) => {
		saving = false;
		release = null;
		const why = (e as Error)?.message ?? String(e);
		// The kernel's exit settles after the snapshot's rejection: wait a task.
		await new Promise((r) => setTimeout(r, 0));
		if (exited) {
			// It never ran past the snapshot: a record this save wrote stays.
			updateButtons();
			throw new Error(`the system ended while it was being saved (${why})`);
		}
		// The machine went on: a record this save wrote is stale.
		if (meta)
			void clearSession(meta.saved).catch(() => {});
		if (vm === k) {
			setStatus("Not suspended", "err");
			conWrite(`\r\n\x1b[31mNot suspended: ${why}. The system runs on.\x1b[0m\r\n`);
		}
		updateButtons();
		throw e instanceof SnapshotCommitError ? new SuspendSaveError(why) : e;
	});
	suspendDone = done.then(() => {}, () => {});
	return hold ? Promise.race([heldP, done]) : done;
}

// Shown again while held: the machine goes on; false if it is gone.
async function continueHeld(): Promise<boolean> {
	const k = vm;
	if (!release || !k)
		return false;
	// Deleted before it goes on: a page closed meanwhile boots cold.
	await clearSession(heldSaved).catch(() => {});
	if (!release)
		return false;
	release("continue");
	await suspendDone;
	return vm === k && !saving;
}

// The Suspended state: the terminals give way to a card with Resume.
function showSuspended(meta: SessionMeta | null, secs = 0) {
	suspendedCard.hidden = !meta;
	$("terms").hidden = !!meta;
	if (!meta)
		return;
	$("suspended-size").textContent = `${(meta.bytes / 1048576).toFixed(0)} MB`;
	setStatus(`Suspended, saved in ${secs.toFixed(1)} s`, "idle");
	updateButtons();
	($("resume") as HTMLButtonElement).focus();
}
$("resume").addEventListener("click", () => {
	if (!busy && !vm)
		void boot(true);
});
suspendButton.addEventListener("click", () => {
	void suspend(false).catch(() => {});
});

const auto = new AutoSuspend({
	get delayS() { return settings.auto ? AUTO_SUSPEND_DELAY_S : null; },
	facts: () => ({ running: vm !== null && up && bootOwned && !busy && !saving, interacted, hidden: document.hidden }),
	suspend: () => suspend(true),
	resume: () => { if (!busy && !vm) void boot(true); },
	continue: continueHeld,
	stopHeld: async () => {
		release?.("stop");
		await suspendDone;
	},
	holdMs: AUTO_SUSPEND_HOLD_MS,
	log: (m) => klogAdd(`[page] suspend when hidden: ${m}`),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
});
document.addEventListener("visibilitychange", () => {
	if (document.hidden)
		auto.hidden();
	else
		auto.shown();
});
// Typing or pasting into a terminal makes the machine worth keeping.
$("terms").addEventListener("keydown", () => { interacted = true; }, true);
$("terms").addEventListener("paste", () => { interacted = true; }, true);

// A deployed site names the exact sources of its kernel (build.json,
// scripts/deploy-pages.sh); the kernel contains GPL code (kwemu and parts
// of unkernel), so its source is linked from the page.
async function showSource() {
	const b = await buildInfo;
	// A development server has no sources to name.
	if (!b?.kernel || !b.kernelRepo || !b.unkernel || !b.unkernelRepo || !b.site)
		return;
	const a = (href: string, text: string) => {
		const e = document.createElement("a");
		e.href = href;
		e.textContent = text;
		return e;
	};
	$("source").append(" Source: ",
		a(`${b.kernelRepo}/tree/${b.kernel}`, `kernel ${b.kernel.slice(0, 12)}`), ", ",
		a(`${b.unkernelRepo}/tree/${b.unkernel}`, `unkernel ${b.unkernel.slice(0, 12)}`), ", ",
		a(b.site, "this page"), ".");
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
	if (vm)
		vm.write("reboot\r");
	else if (suspendedCard.hidden || confirm("Discard the suspended session and boot afresh?"))
		void boot();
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
const setAuto = $("set-auto") as HTMLInputElement;
// Saved over what is stored, which another tab may have changed.
setThemeSel.addEventListener("change", () => {
	const theme = setThemeSel.value as ThemeChoice;
	settings = { ...settings, theme };
	saveSettings({ ...loadSettings(), theme });
	setTheme(theme);
});
setAuto.addEventListener("change", () => {
	const auto = setAuto.checked;
	settings = { ...settings, auto };
	saveSettings({ ...loadSettings(), auto });
});
$("settings-open").addEventListener("click", () => {
	setThemeSel.value = settings.theme;
	setMem.value = String(settings.mem);
	setNet.checked = settings.net;
	setKeep.checked = settings.keep;
	setAuto.checked = settings.auto;
	($("settings-apply") as HTMLButtonElement).disabled = busy || saving;
	// Escape leaves returnValue as the last close set it.
	settingsDialog.returnValue = "";
	settingsDialog.showModal();
});
settingsDialog.addEventListener("close", async () => {
	terminals.focus();
	if (settingsDialog.returnValue !== "apply" || busy)
		return;
	if (saving) {
		// Kept for the next boot; a session being saved now will not match.
		saveSettings({ mem: Number(setMem.value), net: setNet.checked, keep: setKeep.checked, theme: settings.theme, auto: settings.auto });
		return;
	}
	// The boot deletes a saved session (a suspended one too).
	settings = { mem: Number(setMem.value), net: setNet.checked, keep: setKeep.checked, theme: settings.theme, auto: settings.auto };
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
// Erase the data disk; the error if that failed. The stopped kernel's
// worker may still hold it for a moment.
async function eraseDataDisk(): Promise<unknown> {
	let error: unknown;
	for (let i = 0; i < 20; i++) {
		try {
			await resetDataDisk({ name: DATA_DISK, backend: "opfs" });
			return undefined;
		} catch (e) {
			error = e;
			if ((e as Error)?.name !== "DiskInUseError")
				break;
			await new Promise((r) => setTimeout(r, 250));
		}
	}
	return error;
}

resetButton.addEventListener("click", async () => {
	if (busy || saving || !diskOwned)
		return;
	if (!confirm("Erase the data disk (your /etc changes, /root, /home, /usr/local and /var) and boot again?"))
		return;
	setBusy(true);
	await stopKernel("data disk reset");
	setStatus("Erasing the data disk");
	const error = await eraseDataDisk();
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
	void boot(true);
}
