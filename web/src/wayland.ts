// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The guest's Wayland apps in the Display tab (PLAN.md section 3.13),
// reduced from unkernel's web/src/wayland.ts: wland
// (https://github.com/pithings/wland, MPL-2.0), its compositor (wasm) on
// this thread, with its own window handling as it is. The guest runs
// wland's relay (rc.d/wlandr): apps speak Wayland to its unix socket, and
// it dials vsock port WAYLAND_PORT when the first app connects; the apps'
// pixels come in the stream (copy mode: no `buffers`).
// - GL apps (part G3): with the GPU on (vm.gl.gpu) wland gets unkernel's
//   gpuSource() as its `gpu` source, so it offers linux-dmabuf, the relay
//   (--dmabuf virtgpu where the render node is) names each GL buffer by its
//   virtio-gpu resource, and the renderer blits the resource into an
//   ImageBitmap for the window (vm.gl.gpu.image()): no pixel crosses the
//   link. stats() counts those commits and the link's bytes.
// - Vulkan apps (PLAN.md section 3.14): with the Vulkan device (vm.vk) the
//   source also has unkernel's resolveExternal, so wland offers
//   wland_external_buffer_manager_v1 where the relay has --external-buffers
//   (rc.d/wlandr); the kw ICD names each swapchain image by an id (its
//   connection's random token and the image's export id) and the window
//   gets vm.vk.externalImage(), a copy on the Vulkan device: no pixel
//   crosses the link. An id no live program made shows nothing new. Without
//   the device the ICD reads frames back into wl_shm buffers.
// - attachWayland() (main.ts, once the kernel runs) listens on the port.
//   The first connection loads wland (a chunk of its own, with its wasm: a
//   visit that opens no app fetches neither) and starts it on the Display
//   panel; the relay's next connection after a drop (the relay killed, or
//   gone idle) goes to the same wland, which starts a fresh compositor.
//   The relay counts a completed connect as the compositor attached, and
//   the SDK's listener completes every connect, so a connection is only
//   taken when wland will serve it: one at a time (a second one is reset,
//   so its apps fail at once instead of waiting), none once wland failed
//   to load (the listener closes: dials are refused). A connection gone
//   before wland took it (a dial that timed out while wland loaded) is
//   skipped.
// - The link's `open` and `close` events are the Display tab's life
//   (main.ts); the window list and focus give its label. Stopping (the
//   kernel stopped, or a restore replaced it) disposes wland, so a new
//   kernel starts with no windows.
// - Keyboard: the page decides (autoFocus: false), so a window the guest
//   maps takes nothing. focus() (the Display tab selected) gives it to the
//   window that had it, else the topmost; a press on a window gives it to
//   that window; when the window holding it goes (or is minimized) while
//   the display has the page's focus, it passes to the topmost one left.
//   "Topmost" is wland's stacking (the elements' z-index), not windows()'
//   order, which is creation order.
// - Clipboard: wland's bridge, plain text both ways (lib/clipboard.ts): an
//   app's copy is written to the page's clipboard when the display has the
//   page's focus and a key or press there is under 5 s old, else at the
//   next key or press there (a copy made while away lands then); a paste
//   chord there hands the page's clipboard to the focused app.
// - Drags from the host: wland's drag and drop bridge (createDndBridge(),
//   not createWland's, which would claim the whole panel), over an app's
//   surface only (transfers.ts takes the rest of the page): the app sees a
//   Wayland drag, and dropped files as text/uri-list once `hooks.files`
//   put them in the guest's ~/Downloads (dragged text, HTML or a link as it
//   is).
// - Phone width (NARROW): a new window is maximized to the panel.
// - wland's callbacks run inside its event dispatch, where a call into its
//   engine is not safe: maximizing and passing the keyboard on run after
//   it (a microtask).
import type { KernelHandle } from "../../unkernel/js/core/instance.ts";
import type { VsockConnection, VsockListener } from "../../unkernel/js/core/vsock.ts";
import type { DndBridge, Wland, WindowEntry } from "wland/client";
import { gpuSource, stats as bufferStats, type Stats } from "../../unkernel/web/src/wayland/buffers.ts";

/** The host port wland's relay dials (wlandr --link vsock:2:1023). */
export const WAYLAND_PORT = 1023;

/** At this width and below each new window is maximized to the panel. */
const NARROW = "(max-width: 600px)";

export interface WaylandHooks {
	/** wland's container: a positioned box whose size is the apps' screen. */
	panel: HTMLElement;
	/** The relay's link opened (true) or closed (false). */
	link(up: boolean): void;
	/** The windows or the keyboard focus changed: how many windows, the
	 *  title of the focused one (else the last focused, else the topmost),
	 *  and whether a window is new since the last call. */
	windows(count: number, title: string, added: boolean): void;
	/** Files dropped on an app: put them in the guest, resolve their absolute paths. */
	files(files: File[]): Promise<string[]>;
	log(line: string): void;
}

export interface Wayland {
	/** The windows, as wland lists them (none before it loaded). */
	windows(): WindowEntry[];
	/** Give the keyboard to the display (its tab was shown). */
	focus(): void;
	/** An app's surface is at `el` (a drop there is the app's). */
	appAt(el: Element): boolean;
	/** Stop listening and dispose wland: its windows go. */
	stop(): void;
	/** The compositor's counts: GL commits by resource (gpuCommits,
	 *  gpuImages), Vulkan commits by external buffer (extCommits,
	 *  extImages), the link's bytes and commits (null before wland) and
	 *  whether the link offers external buffers (null: no link settled). */
	stats(): Stats & { link: { bytesIn: number; bytesOut: number; commits: number } | null; external: boolean | null };
}

/** Listen for the relay on `vm` and show its apps in `hooks.panel` (see the top). */
export function attachWayland(vm: KernelHandle, hooks: WaylandHooks): Wayland | null {
	if (!vm.vsock)
		return null;
	const listener: VsockListener = vm.vsock.listen(WAYLAND_PORT);
	const { panel, log } = hooks;
	const gpu = gpuSource(vm.gl?.gpu, vm.vk, log);
	let stopped = false;
	let mine: Wland | null = null;
	let dnd: DndBridge | null = null;
	// The window that last had the keyboard (its key), for focus(); whether
	// it still has it; the windows seen (keys), to tell a new one; the new
	// ones not yet maximized (NARROW).
	let lastFocused = "";
	let hadFocus = false;
	const seen = new Set<string>();
	const fresh = new Set<string>();
	// Removes the page's listeners on stop().
	const ac = new AbortController();
	// The connections wland's link takes (see the top). `pending` is a
	// connection waiting for wland (the first while wland loads, or a redial
	// that replaced it): set only while `loading`. `idle` is wland's link
	// waiting for the relay's next connection: set only once wland runs
	// (`mine`). So at most one of them is set.
	let loading = false;
	let pending: VsockConnection | null = null;
	let idle: ((c: VsockConnection | null) => void) | null = null;
	const gone = new WeakSet<VsockConnection>();
	let refusedSaid = false;
	const take = (): Promise<VsockConnection | null> => {
		const c = pending;
		pending = null;
		if (c && !gone.has(c))
			return Promise.resolve(c);
		if (stopped)
			return Promise.resolve(null);
		return new Promise((r) => { idle = r; });
	};
	const link: AsyncIterable<VsockConnection> & { close(): void } = {
		[Symbol.asyncIterator]: () => ({
			next: async (): Promise<IteratorResult<VsockConnection>> => {
				const c = await take();
				return c ? { value: c, done: false } : { value: undefined, done: true };
			},
		}),
		close: () => listener.close(),
	};
	const changed = () => {
		if (stopped || !mine)
			return;
		const list = mine.windows();
		let added = false;
		for (const x of list)
			if (!seen.has(x.key)) {
				seen.add(x.key);
				fresh.add(x.key);
				added = true;
			}
		for (const k of seen)
			if (!list.some((x) => x.key === k))
				seen.delete(k);
		const f = list.find((x) => x.focused && !x.minimized);
		// The window holding the keyboard went or was minimized.
		const passOn = !f && hadFocus;
		hadFocus = !!f;
		if (f)
			lastFocused = f.key;
		const w = f ?? list.find((x) => x.key === lastFocused) ?? topmost(list) ?? list.at(-1);
		hooks.windows(list.length, w?.title ?? "", added);
		if (fresh.size || passOn)
			queueMicrotask(() => after(passOn));
	};
	// The top of wland's stack, of the windows not minimized.
	const topmost = (list: WindowEntry[]): WindowEntry | undefined => {
		let top: WindowEntry | undefined;
		let z = -Infinity;
		for (const x of list) {
			if (x.minimized)
				continue;
			const el = panel.querySelector<HTMLElement>(`[data-wland-window="${CSS.escape(x.key)}"]`);
			const zi = Number(el?.style.zIndex) || 0;
			if (zi >= z) {
				top = x;
				z = zi;
			}
		}
		return top;
	};
	// After wland's dispatch (see the top): maximize the new windows at
	// phone width; pass the keyboard on to the topmost window if the
	// display has the page's focus (else focus() gives it).
	const after = (passOn: boolean) => {
		if (stopped || !mine)
			return;
		const list = mine.windows();
		if (matchMedia(NARROW).matches)
			for (const x of list)
				if (fresh.has(x.key) && !x.maximized)
					x.setMaximized(true);
		fresh.clear();
		if (passOn && !list.some((x) => x.focused && !x.minimized) && panel.contains(document.activeElement))
			topmost(list)?.raise();
	};
	const load = async (first: VsockConnection) => {
		loading = true;
		pending = first;
		log(`[page] wayland: the relay connected (vsock port ${WAYLAND_PORT}); loading wland`);
		const [W, { default: wasm }] = await Promise.all([import("wland/client"), import("wland/wland.wasm?url")]);
		if (stopped)
			return;
		const wl = await W.createWland({
			container: panel,
			wasm,
			link: W.createStreamLink(link),
			...(gpu ? { gpu } : {}),
			autoFocus: false,
			// Its own bridge would claim drags over the whole panel: see `dnd` below.
			dnd: false,
			onWindowsChange: changed,
			onFocusChange: changed,
			onEvent(ev) {
				if (stopped)
					return;
				dnd?.handle(ev);
				if (ev.type === "open") {
					log("[page] wayland: compositor started");
					hooks.link(true);
				} else if (ev.type === "close") {
					log("[page] wayland: the relay's link closed; its apps are gone (it dials again for the next app)");
					hooks.link(false);
				} else if (ev.type === "error")
					log(`[page] wayland: ${ev.detail}`);
			},
		});
		loading = false;
		// A press on a window gives it the keyboard (autoFocus is off).
		panel.addEventListener("pointerdown", (ev) => {
			const el = (ev.target as Element | null)?.closest?.("[data-wland-window]");
			const w = el && mine?.windows().find((x) => x.key === el.getAttribute("data-wland-window"));
			if (w && !w.focused)
				w.raise();
		}, { capture: true, signal: ac.signal });
		// Stopped while wland started: this kernel is gone.
		if (stopped) {
			wl.dispose();
			return;
		}
		mine = wl;
		// Drags over an app's surface only (as unkernel's waylandDnd()): the
		// bridge asks its container only whether an element is in it, and
		// transfers.ts asks appAt() the same. An app reads dropped files
		// once they are in the guest: large ones take a while.
		const region = document.createElement("div");
		region.contains = (n) => !!n && !!wl.view.surfaceOf(n);
		dnd = W.createDndBridge({ engine: wl.engine, view: wl.view, input: wl.input, container: region,
		    files: hooks.files, filesTimeout: 10 * 60_000, log: (l) => log(`[page] wayland: ${l}`) });
	};
	void (async () => {
		for (;;) {
			const c = await listener.accept();
			if (!c || stopped)
				return;
			void c.closed.then(() => gone.add(c));
			if (idle) {
				// wland's link waits for the relay's next connection.
				const r = idle;
				idle = null;
				r(c);
			} else if (!mine && !loading) {
				load(c).catch((e: unknown) => {
					// Nothing will serve the relay: refuse its dials from now on (its apps fail at once).
					// A redial that took the first one's place goes too.
					const p = pending;
					loading = false;
					pending = null;
					p?.reset();
					c.reset();
					listener.close();
					log(`[page] wayland: wland did not load (${(e as Error)?.message ?? e}); the relay's connections are refused`);
				});
			} else if (pending && gone.has(pending)) {
				// The relay dialed again while wland loaded for a connection it gave up on.
				pending = c;
			} else {
				// wland serves a link (or loads for one): one at a time.
				c.reset();
				if (!refusedSaid)
					log(`[page] wayland: a second connection on vsock port ${WAYLAND_PORT} while the relay's link is up: refused (one relay at a time)`);
				refusedSaid = true;
			}
		}
	})();

	return {
		windows: () => mine?.windows() ?? [],
		appAt: (el) => !!mine?.view.surfaceOf(el),
		focus() {
			const list = mine?.windows().filter((w) => !w.minimized) ?? [];
			const w = list.find((x) => x.focused) ?? list.find((x) => x.key === lastFocused) ?? topmost(list);
			if (w)
				w.raise();
			else
				panel.focus({ preventScroll: true });
		},
		stats() {
			const e = mine?.engine.stats;
			return { ...bufferStats, link: e ? { bytesIn: e.bytesIn, bytesOut: e.bytesOut, commits: e.commits } : null,
			    external: mine?.engine.externalBuffers() ?? null };
		},
		stop() {
			if (stopped)
				return;
			stopped = true;
			ac.abort();
			listener.close();
			const r = idle;
			idle = null;
			r?.(null);
			pending = null;
			dnd?.dispose();
			dnd = null;
			mine?.dispose();
			mine = null;
		},
	};
}
