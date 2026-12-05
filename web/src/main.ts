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
// Pause (the top bar, the prefix and z) saves the running machine in the
// browser and holds it; so does a hidden tab by itself (Settings: on by
// default on phones and tablets). Continue, or showing the tab, lets it go
// on in place; a tab closed meanwhile loses nothing: the next load resumes
// the session quietly instead of booting, with the console's screen as it
// was and the terminal tabs attached again to their sessions. A hold that
// lasts too long becomes a stop, and the page offers Resume. Closing a
// running machine someone used asks first (Settings), and a user who stays
// is offered Pause (session.ts, autosuspend.ts). Only the tab that has the
// data disk saves, resumes or deletes the saved session; any cold boot of
// that tab deletes it, since the boot writes the disk.
//
// The guest's Wayland apps show in the Display tab (wayland.ts): the page
// listens for the guest's relay on vsock once the kernel runs (?wayland=0:
// it does not, and the apps are refused). The windows belong to the
// running kernel: stopping it closes them, and a saved session resumes
// without them.

import { createKernelOn, type BootProgress, type KernelHandle } from "../../unkernel/js/core/instance.ts";
import { SnapshotCommitError, type KernelSnapshot } from "../../unkernel/js/core/snapshot.ts";
import { webPlatform } from "../../unkernel/js/web/platform.ts";
import { createAudioOut, type AudioOut } from "../../unkernel/js/web/audio.ts";
import { kwsparseHeader } from "../../unkernel/js/core/kwsparse.ts";
import { dataDiskInfo, resetDataDisk } from "../../unkernel/js/web/disk.ts";
import { ConsoleRouter } from "../../unkernel/js/core/console.ts";
import { probeWebGl2 } from "../../unkernel/js/core/gl.ts";
import { setupSystemPanel } from "./system-panel.ts";
import { setupTransfers, uploadFiles } from "./transfers.ts";
import { setupAsk } from "./ask.ts";
import { DOWNLOAD_COMMAND, downloadCommand } from "./download.ts";
import { openUrl } from "./open.ts";
import { createTerminals, DISPLAY } from "./terminals.ts";
import { APPLE, installShortcuts, PREFIX } from "./keys.ts";
import { attachWayland, type Wayland } from "./wayland.ts";
import { setTheme, THEME_CHOICES, type ThemeChoice } from "./theme.ts";
import { clearSession, GPU_DEFAULT, gpuBlocker, gpuOn, loadSession, resumePlan, saveSession, ScreenTail, sessionInfo, type SessionMeta } from "./session.ts";
import { AutoSuspend, AUTO_SUSPEND_DELAY_S, AUTO_SUSPEND_HOLD_MS, autoSuspendChoice, autoSuspendDelay, isMobile, LEAVE_OFFER_MS,
    LEAVE_STAYED_MS, Pause, SuspendSaveError, wantLeavePrompt, type SuspendFacts } from "./autosuspend.ts";
import { instantFits, instantManifest, plainName, loadInstant, type BuildInfo } from "./instant.ts";
import { chooseDistro, distroImages, distroLabel, DISTRO_DEFAULT, isDistro, resumeRoot, rootRecord, type DistroImage, type DistroName,
    type RootRecord } from "./distro.ts";

// A deployed site's build.json (scripts/deploy-pages.sh): its sources, the
// kernel's and the root's file names (named by content hash), and the
// shipped snapshot (instant.ts). A development server has none, or only
// the snapshot (FBSD_INSTANT).
// Never a cached one: each deploy replaces the hashed names it lists.
const buildInfo: Promise<BuildInfo | null> = fetch(new URL("build.json", location.href), { cache: "no-cache" })
    .then((r) => r.ok ? r.json() as Promise<BuildInfo> : null).catch(() => null);
// Relative to the page, so the site can live under a path (GitHub Pages).
// The renderer is in a directory named by its content hash (virgl.mjs
// loads virgl.wasm from beside itself).
// The root images, Minimal and (on a deploy that has it) Desktop: distro.ts.
// An off-site one only from this deploy's store, fixed at build time
// (web/vite.config.ts).
declare const __IMAGE_STORE__: string;
async function images(): Promise<{ kernel: URL; distros: Map<DistroName, DistroImage>; renderer: URL; vkShader: URL }> {
	const b = await buildInfo;
	const f = b?.files;
	const gl = plainName(f?.gl);
	return {
		kernel: new URL(plainName(f?.kernel) ?? "kernel.wasm", location.href),
		distros: distroImages(b, new URL(location.href), __IMAGE_STORE__),
		renderer: new URL(gl ? `${gl}/virgl.mjs` : "virgl.mjs", location.href),
		vkShader: new URL(gl ? `${gl}/kwvk-naga.wasm` : "kwvk-naga.wasm", location.href),
	};
}
// The settings dialog's choices, kept in the browser and applied at the next
// boot, but for the theme, suspending a hidden tab and the question on
// closing, applied at once; ?distro=minimal or ?distro=desktop boots that
// image for one load (distro.ts), ?net=0 turns the network off for one load,
// ?gpu=0 or ?gpu=1 GPU acceleration off or on, ?vk=0 or ?vk=1 Vulkan off
// or on.
// index.html reads the theme before the page draws. autoSuspend is null
// until the user sets the switch: the device's default (autosuspend.ts);
// gpu too: the saved session's, else GPU_DEFAULT (session.ts gpuOn()); and
// distro: the saved session's, else DISTRO_DEFAULT (distro.ts chooseDistro()).
interface Settings { distro: DistroName | null; mem: number; net: boolean; gpu: boolean | null; vk: boolean; keep: boolean; theme: ThemeChoice; autoSuspend: boolean | null; askLeave: boolean }
const SETTINGS_KEY = "fbsd-unkernel-settings";
const MEMORY_CHOICES = [512, 1024, 2048, 3072];
const MOBILE = isMobile();
function loadSettings(): Settings {
	const d: Settings = { distro: null, mem: 1024, net: true, gpu: null, vk: true, keep: true, theme: "system", autoSuspend: null, askLeave: true };
	try {
		const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Partial<Settings> & { auto?: unknown };
		return {
			distro: isDistro(s.distro) ? s.distro : d.distro,
			mem: MEMORY_CHOICES.includes(s.mem as number) ? (s.mem as number) : d.mem,
			net: typeof s.net === "boolean" ? s.net : d.net,
			gpu: typeof s.gpu === "boolean" ? s.gpu : d.gpu,
			vk: typeof s.vk === "boolean" ? s.vk : d.vk,
			keep: typeof s.keep === "boolean" ? s.keep : d.keep,
			theme: THEME_CHOICES.includes(s.theme as ThemeChoice) ? (s.theme as ThemeChoice) : d.theme,
			autoSuspend: autoSuspendChoice(s),
			askLeave: typeof s.askLeave === "boolean" ? s.askLeave : d.askLeave,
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
// The boot is done once getty greets the console: gettytab's banner ends
// with the tty's name. The shell's prompt is not matched: it is root's own
// (.shrc on the data disk), which the user may change.
const CONSOLE_READY = "(kwcons)";
const WISP = "wss://wisp.deglitch.com/";
const NET_OFF = new URLSearchParams(location.search).get("net") === "0";
// Cleared when Settings choose the image (the URL's too).
let DISTRO_PARAM = new URLSearchParams(location.search).get("distro");
// The site's root images, once the first boot read build.json (Settings).
let siteDistros: ReadonlyMap<DistroName, DistroImage> | null = null;
const WAYLAND_OFF = new URLSearchParams(location.search).get("wayland") === "0";
// Guest GL through kwgpu and unkernel's renderer (virgl.mjs and virgl.wasm,
// on WebGL2), which nothing loads before the guest's first GL use. On by
// default where the page has WebGL2, as unkernel.dev's guest GL; ?gpu=0 or
// ?gpu=1 for one load.
const GPU_PARAM = new URLSearchParams(location.search).get("gpu");
const GPU_WHY = gpuBlocker();
// Guest Vulkan (unkernel's kwvk): the image's ICD talks over vsock port
// 1018 to a renderer on the page's WebGPU, which nothing loads before the
// guest's first VkInstance. On by default where the page has WebGPU.
const VK_PARAM = new URLSearchParams(location.search).get("vk");
const VK_WHY = "gpu" in navigator ? null : "this browser has no WebGPU";
const vkOn = () => !VK_WHY && (VK_PARAM === "0" ? false : VK_PARAM === "1" ? true : settings.vk);

const $ = (id: string) => document.getElementById(id)!;
const dot = $("dot");
const rebootButton = $("reboot") as HTMLButtonElement;
const resetButton = $("reset") as HTMLButtonElement;
const suspendButton = $("suspend") as HTMLButtonElement;
const suspendedCard = $("suspended");
const notice = $("notice");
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
// The running kernel's display (wayland.ts), and how many windows it has.
let wayland: Wayland | null = null;
let windowCount = 0;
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
// The running kernel has the data disk, the network, and the GPU.
let bootOwned = false;
let bootDistro: DistroName = DISTRO_DEFAULT;
// The root image the running kernel has, as a saved session records it.
let bootRoot: RootRecord | undefined;
// What this tab's last boot picked, for a boot that does not read the saved
// session (a retry, Reboot, Reset, Settings): an image or GPU setting the
// visitor never chose keeps following it (distro.ts chooseDistro(),
// session.ts gpuOn()).
let followDistro: DistroName | undefined;
let followGpu: boolean | undefined;
let bootNet = false;
let bootGpu = GPU_DEFAULT;
// This boot's Web Audio output for the sound card (kwsnd), on unless a
// restored snapshot had none: it starts at the first click or key while the
// guest plays (unkernel's js/web/audio.ts), and closes with the kernel.
let audio: AudioOut | null = null;
// Worth keeping when the tab is hidden: typed into since it booted, or resumed.
let interacted = false;
// A deploy replaced the site under this tab (siteUpdated()).
let siteGone = false;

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
	typed: (d) => guestInput(d),
	display: { panel: $("display"), focus: () => wayland?.focus() },
});
installShortcuts(terminals, $("prefix"), { z: () => suspendButton.click() });
// For the page's tests (tests/display-browser.mjs, on the development
// server only): the running kernel and its display.
if (import.meta.env.DEV)
	Object.assign(globalThis, { fbsd: { kernel: () => vm, display: () => wayland } });
for (const e of document.querySelectorAll(".kbd-prefix"))
	e.textContent = PREFIX;
if (APPLE)
	$("prefix-note").textContent = "; Ctrl-A goes to the shell as it is";
// The console, tab 0. What it shows of the guest is kept for a Pause.
const term = terminals.console;
const screen = new ScreenTail();
function conWrite(s: string) {
	screen.push(s);
	term.write(s);
}
// The guest's console tty follows the terminal's size (programs get SIGWINCH).
term.onResize(({ cols, rows }) => vm?.resize(cols, rows));

// Show the guest's Wayland windows (wayland.ts) in the Display tab: the
// tab is there while the relay's link is up, and marked when a window maps
// while it is not shown.
function startDisplay(k: KernelHandle): Wayland | null {
	return attachWayland(k, {
		panel: $("display"),
		link: (up) => {
			windowCount = 0;
			terminals.setDisplay(up);
		},
		windows: (count, title, added) => {
			terminals.displayLabel(title);
			// A new window marks the tab and takes no keyboard: a click
			// or the prefix and w give it (wayland.ts).
			if (added && terminals.current() !== DISPLAY)
				terminals.markDisplay();
			windowCount = count;
		},
		files: uploadFiles,
		log: klogAdd,
	});
}

// The kernel stopped or is about to: its sessions go, and so does
// anything waiting to open one. Whatever sets vm to null calls this.
function kernelGone() {
	userSpace.reject(new Error("The kernel stopped"));
	wayland?.stop();
	wayland = null;
	void audio?.close();
	audio = null;
	windowCount = 0;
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
// A Pause or a suspend when hidden is saving, or holds the kernel at its snapshot point.
let saving = false;
function setBusy(b: boolean) {
	busy = b;
	updateButtons();
}
function updateButtons() {
	rebootButton.disabled = busy || saving;
	resetButton.disabled = busy || saving || !diskOwned || !settings.keep;
	suspendButton.disabled = busy || saving || !vm || !up || !bootOwned || siteGone;
	suspendButton.title = vm && up && !bootOwned ?
	    "Pause: only the tab that keeps changes on the data disk can save its session" :
	    "Pause: save this session and hold it (the tab can then be closed)";
}

// Boot, or with `resume` restore the saved session if it matches (a load,
// Resume); a cold boot of the data disk's owner deletes the saved session.
// `note` is shown first (why a session was not resumed).
async function boot(resume = false, note = "") {
	// This page's build.json names files the site no longer has: the new
	// deploy needs a new page.
	if (siteGone) {
		location.reload();
		return;
	}
	setBusy(true);
	showSuspended(null);
	pause.reset();
	hideNotice();
	hiddenNote = null;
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
	const { kernel, distros, renderer, vkShader } = await images();
	siteDistros = distros;
	const had = diskOwned;
	const owned = settings.keep && await ownDataDisk();
	const net = settings.net && !NET_OFF;
	// A tab that gets the disk only now (another tab let it go) looks at
	// the saved session as a load does, rather than deleting it unseen.
	if (diskOwned && !had)
		resume = true;
	let meta: SessionMeta | null = null;
	let snap: KernelSnapshot | null = null;
	const saved = diskOwned && resume ? await sessionInfo().catch(() => null) : null;
	const pick = chooseDistro(DISTRO_PARAM, settings.distro, distros, saved?.distro ?? followDistro);
	if (pick.warn)
		pageNote(pick.warn);
	const distro = pick.name;
	followDistro = distro;
	let rootImage = distros.get(distro)!;
	const gpu = gpuOn(settings.gpu, GPU_PARAM, GPU_WHY, saved?.gpu ?? followGpu);
	followGpu = gpu;
	if (diskOwned) {
		let plan = resumePlan(saved, { owned, distro, memoryMiB: settings.mem, net, gpu });
		// A session resumes on the image it ran on: a deploy that changed
		// the image leaves the old one in the store (beside the page, for
		// one more deploy) until it is deleted. A cold boot takes the
		// deploy's.
		let resumeOn = rootImage;
		if (plan.resume) {
			const r = await resumeRoot(saved!.root, rootImage, distroLabel(distro), new URL(location.href), __IMAGE_STORE__, imageGone);
			if (r.discard !== undefined)
				plan = { resume: false, discard: r.discard };
			else
				resumeOn = r.root;
		}
		if (plan.resume) {
			meta = saved;
			snap = await loadSession().catch((e: unknown) => {
				pageNote(`The saved session could not be read (${(e as Error)?.message ?? e}); it was deleted.`);
				return null;
			});
			if (snap)
				rootImage = resumeOn;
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
	// shipped snapshot. Once the disk exists this is not tried again. The
	// snapshot's machine is the default one, GPU acceleration on
	// (scripts/mkinstant.ts): any other boots cold, and the saved session
	// takes over from then on.
	let instant: Awaited<ReturnType<typeof loadInstant>> | null = null;
	const im = instantManifest(await buildInfo);
	// The SDK probes for a WebGL2 context at a cold boot only: where the
	// browser gives none (WebGL off, a blocklisted GPU) a cold boot's
	// device has no 3D side, so the snapshot's would not be that machine.
	if (resume && !snap && owned && im &&
	    instantFits(im, { distro, memoryMiB: settings.mem, net, gpu: gpu && probeWebGl2() === "", dataDiskSize: DATA_DISK_SIZE }) &&
	    !(await dataDiskInfo({ name: DATA_DISK, backend: "opfs" }).catch(() => ({ exists: true }))).exists) {
		setStatus("Downloading the snapshot");
		instant = await loadInstant(im, location.href).catch((e: unknown) => {
			pageNote(`The shipped snapshot was not used: ${(e as Error)?.message ?? e}.`);
			return null;
		});
	}
	const vk = vkOn();
	const platform = webPlatform(kernel, gpu ? { module: renderer } : undefined, vk ? {
		shaderWasm: vkShader,
		load: async () => {
			const [host, shader] = await Promise.all([import("../../unkernel/js/core/vk-host.ts"),
			    import("../../unkernel/js/core/vk-shader.ts")]);
			return { VkRenderer: host.VkRenderer, loadVkShader: shader.loadVkShader as (wasm: never) => Promise<unknown> };
		},
	} : undefined);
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
			if (seen.includes(CONSOLE_READY)) {
				answered = true;
				setStatus(`Multi-user${unkept ? " (changes are not kept)" : ""}, booted in ${((performance.now() - t0) / 1000).toFixed(1)} s`, "ok");
				terminals.focus();
			}
		},
	});
	// A restore needs the devices its snapshot had (a session saved
	// before the sound card has none, until a cold boot).
	const from = snap ?? instant?.snap;
	const sound = from ? from.devices?.sound !== undefined : true;
	audio = sound ? createAudioOut({ log: (m) => { if (gen === bootGen) klogAdd(m); } }) : null;
	try {
		vm = await createKernelOn(platform, {
			kernel,
			worker: true,
			sound: audio ?? false,
			...(gpu ? { gl: true, gpu: true } : {}),
			...(vk ? { vk: true } : {}),
			disks: [
				// The size from build.json: Blob does not let the page read Content-Range.
				{
					kind: "http", url: rootImage.url.href, readOnly: true, ...(rootImage.size ? { size: rootImage.size } : {}),
					...(rootImage.parts ? { parts: rootImage.parts.map((p) => ({ url: p.url.href, size: p.size })) } : {}),
					// The warm set: fetched up front, in a few large requests,
					// on a cold boot only (a restore has its caches back).
					...(rootImage.prefetch && !from ? { prefetch: rootImage.prefetch } : {}),
				},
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
			log: (m) => {
				if (gen !== bootGen)
					return;
				klogAdd(m);
				// unkernel's line for a failed request on disk 0, the root.
				if (m.startsWith("[host] block: wda "))
					checkRoot(rootImage.url);
			},
		});
	} catch (e) {
		const why = (e as Error)?.message ?? String(e);
		checkRoot(rootImage.url);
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
		void audio?.close();
		audio = null;
		setBusy(false);
		return;
	}
	bootOwned = owned;
	bootDistro = distro;
	bootRoot = rootRecord(rootImage, new URL(location.href));
	bootNet = net;
	bootGpu = gpu;
	// A resize while the kernel downloaded and started is not lost.
	vm.resize(term.cols, term.rows);
	terminals.update();
	if (!WAYLAND_OFF)
		wayland = startDisplay(vm);
	// The guest's download, open and xdg-open (download.ts, open.ts): host
	// commands, linked in the guest through kwtty once user space runs.
	{
		const k = vm;
		void userSpace.promise.then(() => Promise.all(
		    ([[DOWNLOAD_COMMAND, downloadCommand], ["open", openUrl], ["xdg-open", openUrl]] as const).map(([name, fn]) =>
			k.addCommand(name, fn, { timeout: 120_000 }).catch((e: unknown) => {
				if (gen === bootGen)
					klogAdd(`[page] the guest's ${name}: ${(e as Error)?.message ?? e}`);
			}))), () => undefined);
	}
	if (!inputHooked) {
		inputHooked = true;
		term.onData((d) => {
			guestInput(d);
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
	// hold that became a stop ends it at its snapshot; this one's exit then reports nothing.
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

// Pause and suspending a hidden tab: the kernel parks, the session is
// stored (session.ts) while it waits at its snapshot point, and it is held
// there only once that committed, resolving "held", until continueHeld()
// lets it go on or the hold becomes a stop (the Suspended card). A refusal
// (a stopped process, I/O in flight) or a failed save leaves it running.
let suspendDone: Promise<void> = Promise.resolve();
let release: ((how: "stop" | "continue") => void) | null = null;
// The held session's record (SessionMeta.saved).
let heldSaved = 0;
function suspend(): Promise<"held" | "stopped"> {
	const k = vm;
	if (siteGone)
		return Promise.reject(new Error("the site was updated: a session saved now could not resume"));
	if (!k || !up || !bootOwned || busy || saving)
		return Promise.reject(new Error("the system is not running here"));
	saving = true;
	updateButtons();
	const before = statusNow;
	const t0 = performance.now();
	let secs = 0;
	let wasHeld = false;
	let meta: SessionMeta | null = null;
	let goOn = false;
	let exited = false;
	void k.exited.then(() => { exited = true; });
	setStatus("Saving the session");
	let held!: () => void;
	const heldP = new Promise<"held">((r) => { held = () => r("held"); });
	const p = k.snapshot({
		commit: async (snap, signal) => {
			meta = await saveSession(snap, { distro: bootDistro, root: bootRoot, net: bootNet, gpu: bootGpu, screen: screen.text(), terminals: terminals.saved(), shown: terminals.currentTerminal() }, signal);
			// Given up after it was stored (the commit's timeout): the
			// machine runs on past it, so it must not resume.
			if (signal.aborted)
				await clearSession(meta.saved);
		},
		hold: (_snap: KernelSnapshot, signal: AbortSignal) => new Promise<"stop" | "continue">((res) => {
			heldSaved = meta!.saved;
			secs = (performance.now() - t0) / 1000;
			wasHeld = true;
			release = (how) => { goOn = how === "continue"; release = null; res(how); };
			signal.addEventListener("abort", () => release?.("stop"), { once: true });
			setStatus("Paused", "idle");
			$("terms").classList.add("held");
			held();
		}),
	});
	// The hold became a stop, or the kernel ended while held: its record
	// stays, and the Suspended card offers Resume.
	const heldStopped = () => {
		if (vm === k) {
			vm = null;
			bootGen++;
			kernelGone();
		}
		pause.ended();
		showSuspended(meta, secs);
		auto.heldEnded();
		return "stopped" as const;
	};
	const done = p.then(() => {
		saving = false;
		release = null;
		$("terms").classList.remove("held");
		if (goOn) {
			// It went on, or ended just then: continueHeld() deleted the
			// record either way, and an exit is reported by boot().
			if (!exited)
				setStatus(...before);
			updateButtons();
			return "stopped" as const;
		}
		return heldStopped();
	}, async (e: unknown) => {
		saving = false;
		release = null;
		$("terms").classList.remove("held");
		const why = (e as Error)?.message ?? String(e);
		// The kernel's exit settles after the snapshot's rejection: wait a task.
		await new Promise((r) => setTimeout(r, 0));
		if (exited) {
			// It never ran past the snapshot: a record this save wrote stays.
			if (wasHeld && !goOn)
				return heldStopped();
			updateButtons();
			throw new Error(`the system ended while it was being saved (${why})`);
		}
		// The machine went on: a record this save wrote is stale.
		if (meta)
			void clearSession(meta.saved).catch(() => {});
		if (vm === k)
			setStatus(...before);
		updateButtons();
		throw e instanceof SnapshotCommitError ? new SuspendSaveError(why) : e;
	});
	suspendDone = done.then(() => {}, () => {});
	return Promise.race([heldP, done]);
}

// Continue, or shown again: the held machine goes on; false if it is gone.
async function continueHeld(): Promise<boolean> {
	const k = vm;
	const r = release;
	if (!r || !k)
		return false;
	// Deleted before it goes on: a page closed meanwhile boots cold.
	await clearSession(heldSaved).catch(() => {});
	if (release !== r)
		return false;
	r("continue");
	await suspendDone;
	return vm === k && !saving;
}
async function stopHeld() {
	release?.("stop");
	await suspendDone;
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

// The notice over the terminals: Paused (with Continue), the offer of
// Pause after the user stayed on the page, why something was not saved, or
// that the site was updated (with Reload; it stays), or that files were
// copied in (transfers.ts). One at a time; `ms`
// hides it after that long.
let noticeRun: (() => void) | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
type NoticeKind = "paused" | "offer" | "failed" | "gone" | "transfer" | "";
let noticeKind: NoticeKind = "";
function showNotice(kind: NoticeKind, text: string, action?: { label: string; run: () => void }, ms?: number) {
	// Nothing replaces the offer to reload a site that was updated.
	if (noticeKind === "gone")
		return;
	clearTimeout(noticeTimer);
	noticeKind = kind;
	$("notice-text").textContent = text;
	const b = $("notice-action");
	b.hidden = !action;
	b.textContent = action?.label ?? "";
	noticeRun = action?.run ?? null;
	notice.hidden = false;
	if (ms)
		noticeTimer = setTimeout(() => hideNotice(kind), ms);
}
// Hide the notice (only if it is `kind`'s).
function hideNotice(kind?: NoticeKind) {
	if (kind && kind !== noticeKind)
		return;
	clearTimeout(noticeTimer);
	notice.hidden = true;
	noticeRun = null;
	noticeKind = "";
}
$("notice-action").addEventListener("click", () => {
	const run = noticeRun;
	hideNotice();
	run?.();
	terminals.focus();
});
// A note from a hidden tab waits until it is shown.
let hiddenNote: string | null = null;
function noteFailure(text: string) {
	if (document.hidden)
		hiddenNote = text;
	else
		showNotice("failed", text, undefined, 8000);
}

// The site's files are named by content hash, and a deploy keeps only the
// previous deploy's (scripts/deploy-pages.sh): a tab running an older one
// finds its root image gone, and the guest gets EIO for every block it had
// not read yet. A failed read of the root (or a failed boot) asks the
// server for the image; if it is gone, the site was updated: say so, offer
// a reload, and stop offering Pause. A session saved now could not resume
// anyway: its image is the one gone (a resumed session may run on an
// earlier deploy's, distro.ts resumeRoot()), and the next load deletes it.
// Another failure (offline) is left to the guest. The URL asked about is
// the running boot's root.
let rootProbe = false;
function checkRoot(root: URL) {
	if (siteGone || rootProbe)
		return;
	rootProbe = true;
	void imageGone(root).then((gone) => {
		if (gone)
			siteUpdated();
	}).finally(() => { rootProbe = false; });
}
/** Whether the server says `url` is gone; false when it cannot be asked (offline, or no answer in 10 s). */
async function imageGone(url: URL): Promise<boolean> {
	try {
		const r = await fetch(url, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(10_000) });
		return r.status === 404 || r.status === 410;
	} catch {
		return false;
	}
}
function siteUpdated() {
	siteGone = true;
	klogAdd("[page] the site was updated: this tab's root image is gone from the server");
	updateButtons();
	auto.update();
	setStatus("Site updated: reload to continue", "err");
	showNotice("gone", "This site was updated, and the system files this tab runs are gone from the server: " +
	    "reading them fails. Reload to continue with the new version; " +
	    (bootOwned ? "files on the data disk are kept, unsaved work in this tab is lost." : "unsaved work in this tab is lost."),
	    { label: "Reload", run: () => location.reload() });
}

// What the page knows for autosuspend.ts.
function facts(): SuspendFacts {
	return {
		running: vm !== null && up && bootOwned && !busy && !saving && !siteGone,
		suspending: saving,
		held: release !== null,
		interacted,
		hidden: document.hidden,
	};
}

const pause = new Pause({
	suspend,
	// Continued as the tab was hidden: a phone's hidden tab is considered.
	continue: async () => {
		const ok = await continueHeld();
		if (ok)
			auto.update();
		return ok;
	},
	stopHeld,
	holdMs: AUTO_SUSPEND_HOLD_MS,
	notice: (on) => {
		if (on)
			showNotice("paused", "Paused: this session is saved in this browser; you can close this tab.",
			    { label: "Continue", run: () => pause.continue() });
		else
			hideNotice("paused");
	},
	log: (m) => klogAdd(`[page] pause: ${m}`),
	failed: (m) => noteFailure(vm ? `Not saved: ${m}; the system runs on.` : `Not saved: ${m}.`),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
});
suspendButton.addEventListener("click", () => {
	hideNotice("offer");
	pause.pause();
});

const auto = new AutoSuspend({
	get delayS() { return autoSuspendDelay(settings.autoSuspend, MOBILE); },
	facts,
	suspend,
	resume: () => { if (!busy && !vm) void boot(true); },
	continue: continueHeld,
	stopHeld,
	holdMs: AUTO_SUSPEND_HOLD_MS,
	log: (m) => klogAdd(`[page] suspend when hidden: ${m}`),
	failed: noteFailure,
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
});
document.addEventListener("visibilitychange", () => {
	if (document.hidden) {
		auto.hidden();
		return;
	}
	auto.shown();
	if (hiddenNote !== null) {
		showNotice("failed", hiddenNote, undefined, 8000);
		hiddenNote = null;
	}
});
// Input for the guest from any terminal (what xterm passes on: not the
// browser's own keys, such as Cmd-W or a reload, nor the prefix's) ends a
// pause and drops the notice that offers one. Focus reports, which a guest
// program may ask for, are not the user's input.
function guestInput(d: string) {
	if (d === "\x1b[I" || d === "\x1b[O")
		return;
	hideNotice("offer");
	if (pause.state === "paused")
		pause.continue();
}
// Typing into, pasting into or clicking a terminal makes the machine worth
// keeping.
for (const ev of ["keydown", "paste", "pointerdown"]) {
	$("terms").addEventListener(ev, (e) => {
		if (e.isTrusted)
			interacted = true;
	}, true);
}

// The question on closing a used machine that runs or is being saved (the
// browser's own text, after the user interacted; mostly not on phones).
// Asked in any tab, also one without the data disk, whose machine is lost
// all the same. Nothing can be saved from inside it, and a user who stays
// may simply go on working, so nothing happens by itself: a notice offers
// Pause for a moment.
let leaveTimer: ReturnType<typeof setTimeout> | undefined;
let leaveFocus: (() => void) | null = null;
function leaveStop() {
	clearTimeout(leaveTimer);
	if (leaveFocus)
		removeEventListener("focus", leaveFocus);
	leaveFocus = null;
}
addEventListener("beforeunload", (e) => {
	const f = { ...facts(), running: vm !== null && up && !busy && !saving };
	if (!wantLeavePrompt(f, settings.askLeave))
		return;
	e.preventDefault();
	e.returnValue = ""; // engines before the preventDefault() form
	leaveStop();
	// Timers wait while Chrome and Safari ask; Firefox asks from its parent
	// process, so the page also waits to have the focus back. This runs once
	// the user stayed (or, briefly, while a navigation commits).
	leaveTimer = setTimeout(() => {
		const stayed = () => {
			leaveStop();
			leaveStayed();
		};
		if (document.hasFocus())
			stayed();
		else {
			leaveFocus = stayed;
			addEventListener("focus", stayed);
		}
	}, LEAVE_STAYED_MS);
});
// The user stayed: offer Pause, for a moment; doing nothing keeps it running.
function leaveStayed() {
	if (!facts().running || pause.state !== "idle")
		return;
	const windows = windowCount ? " The Display tab's windows are not saved." : "";
	showNotice("offer", `Pause to save this session before closing?${windows}`, {
		label: "Pause",
		run: () => { if (facts().running) pause.pause(); },
	}, LEAVE_OFFER_MS);
}
// Left after all (or into the back-forward cache): nothing more to do.
addEventListener("pagehide", leaveStop);

// A deployed site names the exact sources of its kernel (build.json,
// scripts/deploy-pages.sh); the kernel contains GPL code (kwemu and parts
// of unkernel), so its source is linked from the page, with wland's (the
// Display tab's compositor, MPL-2.0, and the image's relay).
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
	// wland: the Display tab's compositor (wasm) and the image's relay.
	const wland = b.wland && b.wlandRepo ? `${b.wlandRepo}/tree/${b.wland}` : "";
	$("source").append(" Source: ",
		a(`${b.kernelRepo}/tree/${b.kernel}`, `kernel ${b.kernel.slice(0, 12)}`), ", ",
		a(`${b.unkernelRepo}/tree/${b.unkernel}`, `unkernel ${b.unkernel.slice(0, 12)}`), ", ",
		...(wland ? [a(wland, `wland ${b.wland!.slice(0, 12)}`), ", "] : []),
		a(b.site, "this page"), ".");
	if (wland)
		($("wland-source") as HTMLAnchorElement).href = wland;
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
setupAsk(() => terminals.focus());
setupTransfers({
	// Not while paused or saving: the machine runs nothing then.
	vm: () => (vm !== null && up && !busy && !saving && release === null ? vm : null),
	appAt: (el) => !!wayland && el.closest("#display") !== null && wayland.appAt(el),
	// Over no other notice.
	notify: (text) => {
		if (noticeKind === "" || noticeKind === "transfer")
			showNotice("transfer", text, undefined, 6000);
	},
	log: klogAdd,
});

// Settings: shown with the current choices; "Save and reboot" keeps them
// and boots again with them (stopping the kernel, as a reset does).
const settingsDialog = $("settings") as HTMLDialogElement;
const setMem = $("set-mem") as HTMLSelectElement;
const setNet = $("set-net") as HTMLInputElement;
const setGpu = $("set-gpu") as HTMLInputElement;
const setVk = $("set-vk") as HTMLInputElement;
if (GPU_WHY) {
	setGpu.disabled = true;
	setGpu.parentElement!.title = GPU_WHY;
}
if (VK_WHY) {
	setVk.disabled = true;
	setVk.parentElement!.title = VK_WHY;
}
const setKeep = $("set-keep") as HTMLInputElement;
const optDistro = (n: DistroName) => $(`opt-distro-${n}`) as HTMLInputElement;
const distroShown = (): DistroName => optDistro("desktop").checked ? "desktop" : "minimal";
const setThemeSel = $("set-theme") as HTMLSelectElement;
const setAuto = $("set-auto") as HTMLInputElement;
const setAskLeave = $("set-askleave") as HTMLInputElement;
$("set-auto-when").textContent = MOBILE ? "at once" : `after ${AUTO_SUSPEND_DELAY_S}\u00a0s`;
// Saved over what is stored, which another tab may have changed.
setThemeSel.addEventListener("change", () => {
	const theme = setThemeSel.value as ThemeChoice;
	settings = { ...settings, theme };
	saveSettings({ ...loadSettings(), theme });
	setTheme(theme);
});
setAuto.addEventListener("change", () => {
	const autoSuspend = setAuto.checked;
	settings = { ...settings, autoSuspend };
	saveSettings({ ...loadSettings(), autoSuspend });
});
setAskLeave.addEventListener("change", () => {
	const askLeave = setAskLeave.checked;
	settings = { ...settings, askLeave };
	saveSettings({ ...loadSettings(), askLeave });
});
// The GPU switch as the dialog opened, and what Apply keeps: the box as
// applied, but a setting not set yet (null) stays so while the box shows
// GPU_DEFAULT unchanged, so it follows the default. The image radio as the
// dialog opened: Apply keeps the setting (null too) unless it was changed.
let gpuShown = false;
const gpuSetting = () => GPU_WHY ? settings.gpu :
    settings.gpu === null && setGpu.checked === gpuShown && setGpu.checked === GPU_DEFAULT ? null : setGpu.checked;
let distroOpened: DistroName = DISTRO_DEFAULT;
const distroSetting = (): DistroName | null => distroShown() === distroOpened ? settings.distro : distroShown();
$("settings-open").addEventListener("click", () => {
	setThemeSel.value = settings.theme;
	// A site without the Desktop image offers Minimal only.
	optDistro("desktop").disabled = !siteDistros?.has("desktop");
	$("opt-distro-desktop-row").hidden = optDistro("desktop").disabled;
	optDistro(bootDistro).checked = true;
	distroOpened = bootDistro;
	setMem.value = String(settings.mem);
	setNet.checked = settings.net;
	setGpu.checked = (settings.gpu ?? bootGpu) && !GPU_WHY;
	gpuShown = setGpu.checked;
	setVk.checked = settings.vk && !VK_WHY;
	setKeep.checked = settings.keep;
	setAuto.checked = autoSuspendDelay(settings.autoSuspend, MOBILE) !== null;
	setAskLeave.checked = settings.askLeave;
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
		saveSettings({ ...settings, distro: distroSetting(), mem: Number(setMem.value), net: setNet.checked, gpu: gpuSetting(), vk: VK_WHY ? settings.vk : setVk.checked, keep: setKeep.checked });
		return;
	}
	// The boot deletes a saved session (a suspended one too).
	if (DISTRO_PARAM !== null && distroShown() !== bootDistro) {
		DISTRO_PARAM = null;
		const u = new URL(location.href);
		u.searchParams.delete("distro");
		history.replaceState(history.state, "", u);
	}
	settings = { ...settings, distro: distroSetting(), mem: Number(setMem.value), net: setNet.checked, gpu: gpuSetting(), vk: VK_WHY ? settings.vk : setVk.checked, keep: setKeep.checked };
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
