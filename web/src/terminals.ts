// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The terminal tabs, adapted from unkernel's web/src/wterms.ts,
// termtabs.ts and terminals.ts without their windows. Tab 0 is the
// console (main.ts drives it: the kernel's console through vm.write and
// vm.resize); tabs 1 to 9 are shell sessions over vsock (sessions.ts:
// root's login shell from the guest's kwtty), each with its own xterm.js
// terminal, pty and size.
// - Every terminal's element is stacked in one box (#terms); only the shown
//   one is visible, the others are hidden with visibility and inert. They
//   all keep the box's size: one ResizeObserver fits them all, and each
//   size goes to its session (resize(), SIGWINCH) or, for the console,
//   to the kernel (main.ts).
// - The strip shows a tab per terminal: the console's ("Console"), then
//   "ttyN", or "N: " and the title a program set (OSC 0 or 2). A click
//   shows one; a middle click, its close button or Delete closes it; the
//   arrow keys move along the strip. "+" opens the lowest free number,
//   only while the kernel runs (opening waits for kwtty: sessions.ts).
// - Closing a tab hangs up its session; while its shell runs, it asks
//   first, as unkernel does. The shell exiting closes its tab; a session
//   that ended otherwise (a signal, a lost connection, a failure to open)
//   keeps its tab with why until it is closed (Enter in it, or its close).
//   The kernel stopping closes them all and shows the console (closeAll()).
// - Suspend (main.ts) records each open tab's number and detachable
//   session (saved()); after a resume, reattach() opens the same tabs on
//   those sessions, which replay their recent output.
// - The Display tab (main.ts, wayland.ts) shows the guest's Wayland
//   windows: its panel (#display) is stacked with the terminals, and its
//   tab follows them in the strip while the relay's link is up
//   (setDisplay()), labelled with the focused window's title
//   (displayLabel()) and marked while a window mapped since it was last
//   shown (markDisplay()). Shown, it gives the keyboard to the display
//   (TerminalsOptions.display.focus); hidden, focus in it is dropped as in
//   a hidden terminal, so the keys go to the tab shown.
// - Keyboard shortcuts: keys.ts.
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { ShellSession, type Spawner } from "./sessions.ts";
import { TERM_THEME } from "./theme.ts";

const MAX_TERMINALS = 9;
const SGR = { gray: "\x1b[90m", red: "\x1b[1;31m", off: "\x1b[0m" };
const SVG_NS = "http://www.w3.org/2000/svg";
/** The Display tab's number (select(); keys.ts: the prefix and w). */
export const DISPLAY = 10;

export interface TerminalsOptions {
	/** The box the terminals are stacked in. */
	stack: HTMLElement;
	/** The tab strip (role tablist). */
	strip: HTMLElement;
	/** The "+" button. */
	add: HTMLButtonElement;
	/** The kernel once user space runs; rejects if it never does. */
	ready: () => Promise<Spawner>;
	/** The kernel is starting or running. */
	alive: () => boolean;
	/** How the shortcuts are written in the hints ("Ctrl-A", keys.ts). */
	prefix: string;
	/** Input for the guest from a terminal tab (keys, a paste, mouse reports). */
	typed?: (d: string) => void;
	/** The Display tab's panel, and what gives the display the keyboard. */
	display?: { panel: HTMLElement; focus(): void };
}

export interface Terminals {
	/** The console's terminal, tab 0. */
	readonly console: Terminal;
	/** The shown tab's number. */
	current(): number;
	/** The shown terminal's number, or with the Display tab shown the terminal shown before it. */
	currentTerminal(): number;
	/** Show tab n (if it is open) and, unless `focus` is false, give it the keyboard. */
	select(n: number, focus?: boolean): void;
	/** Open a new terminal tab and show it. */
	open(): void;
	/** The open tabs' numbers and session ids (those that have one). */
	saved(): Array<{ n: number; id: string }>;
	/** Open these tabs on their saved sessions (after a resume) and show tab `shown`. */
	reattach(list: ReadonlyArray<{ n: number; id: string }>, shown: number): void;
	/** Close tab n (asking first while its shell runs); the console stays. */
	close(n: number): void;
	/** Close every session's tab and show the console (the kernel stopped). */
	closeAll(): void;
	/** Focus the shown tab's terminal. */
	focus(): void;
	/** The kernel started or stopped: "+" follows. */
	update(): void;
	/** Show or remove the Display tab (removed, its panel stays, hidden). */
	setDisplay(on: boolean): void;
	/** The Display tab's label: a window's title, or "" for none. */
	displayLabel(title: string): void;
	/** Mark the Display tab (a window mapped while it is not shown);
	 *  showing it clears the mark. */
	markDisplay(): void;
}

/** A tab in the strip and its panel. */
interface Strip {
	n: number;
	el: HTMLElement;
	/** Its tab in the strip (the role="tab" button) and that button's text. */
	tab: HTMLButtonElement;
	label: HTMLElement;
	/** Its wrapper in the strip, with the close button. */
	item: HTMLElement;
}

interface Tab extends Strip {
	term: Terminal;
	fit: FitAddon;
	/** null for the console. */
	session: ShellSession | null;
	/** A program's title for it (OSC 0 or 2), or "". */
	title: string;
}

function makeTerminal(el: HTMLElement): { term: Terminal; fit: FitAddon } {
	const term = new Terminal({
		fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
		fontSize: 13,
		cursorBlink: true,
		convertEol: false,
		scrollback: 5000,
		theme: TERM_THEME,
	});
	const fit = new FitAddon();
	term.loadAddon(fit);
	term.open(el);
	return { term, fit };
}

function icon(paths: string): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("viewBox", "0 0 16 16");
	svg.setAttribute("aria-hidden", "true");
	const p = document.createElementNS(SVG_NS, "path");
	p.setAttribute("d", paths);
	svg.append(p);
	return svg;
}

export function createTerminals(opts: TerminalsOptions): Terminals {
	const tabs = new Map<number, Tab>();
	let shown = -1;
	let display: Strip | null = null;
	let displayTitle = "";
	/** The terminal shown before the Display tab, which takes its place when it goes. */
	let lastTerm = 0;
	const strip = (n: number): Strip | undefined => n === DISPLAY ? display ?? undefined : tabs.get(n);
	const clean = (s: string) => s.replace(/[\p{C}]/gu, "").trim().slice(0, 80);

	function addTab(n: number): Tab {
		const el = document.createElement("div");
		el.className = "term";
		el.id = `term-${n}`;
		el.setAttribute("role", "tabpanel");
		opts.stack.append(el);
		const item = document.createElement("span");
		item.className = "tab";
		item.setAttribute("role", "presentation");
		const tab = document.createElement("button");
		tab.type = "button";
		tab.setAttribute("role", "tab");
		tab.setAttribute("aria-controls", el.id);
		tab.id = `tab-${n}`;
		el.setAttribute("aria-labelledby", tab.id);
		const label = document.createElement("span");
		label.className = "tab-label";
		tab.append(label);
		item.append(tab);
		const { term, fit } = makeTerminal(el);
		const t: Tab = { n, el, term, fit, tab, label, item, session: null, title: "" };
		tab.addEventListener("click", () => select(n));
		if (n !== 0) {
			const x = document.createElement("button");
			x.type = "button";
			x.className = "tab-close";
			// Not in the tab list for assistive technology: Delete closes.
			x.tabIndex = -1;
			x.setAttribute("aria-hidden", "true");
			x.title = `Close (${opts.prefix} x)`;
			x.append(icon("M4.5 4.5l7 7M11.5 4.5l-7 7"));
			x.addEventListener("click", () => close(n));
			item.append(x);
			// Middle click closes; its mousedown would start autoscroll.
			item.addEventListener("mousedown", (e) => { if (e.button === 1) e.preventDefault(); });
			item.addEventListener("auxclick", (e) => {
				if (e.button === 1) {
					e.preventDefault();
					close(n);
				}
			});
			term.onTitleChange((s) => {
				// No control or bidi characters: they could disguise it.
				t.title = clean(s);
				render(t);
			});
		}
		// Keep the tabs in their numbers' order.
		const after = [...tabs.values()].filter((o) => o.n < n).sort((a, b) => b.n - a.n)[0];
		if (after)
			after.item.after(item);
		else
			opts.strip.prepend(item);
		tabs.set(n, t);
		setShown(t, false);
		render(t);
		return t;
	}

	/** The tab's text, tooltip and state. */
	function render(t: Tab) {
		const s = t.session;
		const name = t.n === 0 ? "Console" : t.title ? `${t.n}: ${t.title}` : `tty${t.n}`;
		t.label.textContent = name;
		t.item.classList.toggle("opening", s?.state === "opening");
		t.item.classList.toggle("ended", s?.state === "ended");
		t.tab.setAttribute("aria-label", s?.state === "opening" ? `${name}, opening` : s?.state === "ended" ? `${name}, ended` : name);
		const keys = `${opts.prefix} ${t.n}`;
		t.tab.title = t.n === 0 ? `The kernel's console (${keys})` :
		    s?.state === "open" ? `tty${t.n}: /dev/pts/${s.pts}, shell pid ${s.pid} (${keys})` :
		    s?.state === "ended" ? `tty${t.n}: ended` : `tty${t.n}: opening`;
	}

	function setShown(t: Strip, on: boolean) {
		t.el.classList.toggle("shown", on);
		t.el.inert = !on;
		t.tab.setAttribute("aria-selected", String(on));
		t.tab.tabIndex = on ? 0 : -1;
		t.item.classList.toggle("active", on);
		if (on && t === display && t.item.classList.contains("new")) {
			t.item.classList.remove("new");
			displayLabel(displayTitle);
		}
		// Focus in a hidden one would type into it unseen.
		if (!on && t.el.contains(document.activeElement))
			(document.activeElement as HTMLElement).blur();
	}

	function select(n: number, focus = true) {
		const s = strip(n);
		if (!s)
			return;
		if (n !== shown) {
			const old = strip(shown);
			if (old)
				setShown(old, false);
			setShown(s, true);
			shown = n;
		}
		s.item.scrollIntoView({ block: "nearest", inline: "nearest" });
		const t = tabs.get(n);
		if (!t) {
			if (focus)
				opts.display?.focus();
			return;
		}
		lastTerm = n;
		fitTab(t);
		if (focus)
			t.term.focus();
	}

	function setDisplay(on: boolean) {
		const panel = opts.display?.panel;
		if (!panel || on === !!display)
			return;
		if (!on) {
			const d = display!;
			if (shown === DISPLAY) {
				// The keyboard follows only if the display had it.
				const had = d.el.contains(document.activeElement);
				setShown(d, false);
				shown = -1;
				select(tabs.has(lastTerm) ? lastTerm : 0, had);
			}
			d.item.remove();
			display = null;
			return;
		}
		const item = document.createElement("span");
		item.className = "tab";
		item.setAttribute("role", "presentation");
		const tab = document.createElement("button");
		tab.type = "button";
		tab.setAttribute("role", "tab");
		tab.setAttribute("aria-controls", panel.id);
		tab.id = "tab-display";
		tab.title = `The guest's Wayland windows (${opts.prefix} w)`;
		const label = document.createElement("span");
		label.className = "tab-label";
		tab.append(label);
		item.append(tab);
		tab.addEventListener("click", () => select(DISPLAY));
		// After every terminal's tab: addTab() puts those after their predecessors.
		opts.strip.append(item);
		display = { n: DISPLAY, el: panel, tab, label, item };
		setShown(display, false);
		displayLabel("");
	}

	function displayLabel(title: string) {
		if (!display)
			return;
		displayTitle = title;
		const name = clean(title) || "Display";
		const mark = display.item.classList.contains("new") ? ", new window" : "";
		display.label.textContent = name;
		display.tab.setAttribute("aria-label", (name === "Display" ? name : `Display: ${name}`) + mark);
	}

	function markDisplay() {
		if (!display || shown === DISPLAY)
			return;
		display.item.classList.add("new");
		displayLabel(displayTitle);
	}

	function fitTab(t: Tab) {
		try {
			t.fit.fit();
		} catch {
			/* Not laid out (the page is hidden): the next resize fits it. */
		}
	}

	function update() {
		opts.add.disabled = !opts.alive() || tabs.size > MAX_TERMINALS;
	}

	function remove(t: Tab) {
		if (tabs.get(t.n) !== t)
			return;
		tabs.delete(t.n);
		if (shown === t.n) {
			// The tab to its left takes its place.
			setShown(t, false);
			shown = -1;
			select([...tabs.keys()].filter((k) => k < t.n).sort((a, b) => b - a)[0] ?? 0);
		}
		t.term.dispose();
		t.el.remove();
		t.item.remove();
		update();
	}

	function input(t: Tab, d: string) {
		opts.typed?.(d);
		const s = t.session!;
		// After this key's handling: closing disposes the terminal.
		if (s.state === "ended" && d.includes("\r"))
			setTimeout(() => { if (tabs.get(t.n) === t) close(t.n); });
		else
			s.write(d);
	}

	function open() {
		if (!opts.alive())
			return;
		let n = 1;
		while (tabs.has(n))
			n++;
		if (n > MAX_TERMINALS)
			return;
		openTab(n);
		select(n);
	}

	function openTab(n: number, attach?: string) {
		const t = addTab(n);
		const write = (s: string) => t.term.write(s);
		// A line while it waits (the guest may still be booting), cleared once it opens.
		let waiting = false;
		let waitTimer: ReturnType<typeof setTimeout> | undefined;
		const session = new ShellSession({
			ready: opts.ready,
			alive: opts.alive,
			size: () => {
				fitTab(t);
				return { cols: t.term.cols, rows: t.term.rows };
			},
			output: (d) => new Promise<void>((r) => t.term.write(d, r)),
			attach,
			changed: () => {
				clearTimeout(waitTimer);
				if (waiting)
					write("\r\x1b[2K");
				waiting = false;
				if (session.state === "ended") {
					if (!session.note) {
						remove(t);
						return;
					}
					write(`\r\n${SGR.red}${session.note.replace(/\n/g, "\r\n")}${SGR.off}\r\n` +
					    `${SGR.gray}Enter or ${opts.prefix} x closes this tab.${SGR.off}\r\n`);
				}
				render(t);
			},
		});
		t.session = session;
		t.term.onData((d) => input(t, d));
		// Mouse reports in X10 encoding: bytes, one per character.
		t.term.onBinary((d) => session.write(Uint8Array.from(d, (c) => c.charCodeAt(0))));
		t.term.onResize(({ cols, rows }) => session.resize(cols, rows));
		waitTimer = setTimeout(() => {
			if (session.state !== "opening")
				return;
			waiting = true;
			write(`${SGR.gray}Waiting for the guest's terminal server\u2026${SGR.off}`);
		}, 300);
		render(t);
		update();
		void session.open();
	}

	function saved() {
		const list: Array<{ n: number; id: string }> = [];
		for (const t of tabs.values()) {
			const id = t.session?.state === "open" ? t.session.sessionId : undefined;
			if (id !== undefined)
				list.push({ n: t.n, id });
		}
		return list.sort((a, b) => a.n - b.n);
	}

	function reattach(list: ReadonlyArray<{ n: number; id: string }>, n: number) {
		for (const s of list)
			if (s.n >= 1 && s.n <= MAX_TERMINALS && !tabs.has(s.n))
				openTab(s.n, s.id);
		select(tabs.has(n) ? n : 0, false);
	}

	function close(n: number) {
		const t = tabs.get(n);
		if (!t || !t.session)
			return;
		if (t.session.state === "open" &&
		    !confirm(`Close tty${n}? Its shell and the programs started from it are hung up (SIGHUP).`)) {
			t.term.focus();
			return;
		}
		const s = t.session;
		remove(t);
		void s.close();
	}

	function closeAll() {
		for (const t of [...tabs.values()]) {
			if (!t.session)
				continue;
			const s = t.session;
			remove(t);
			void s.close();
		}
		setDisplay(false);
		select(0, false);
	}

	// The arrow keys move along the strip, as in any tab list.
	opts.strip.addEventListener("keydown", (e) => {
		if (e.key === "Delete") {
			e.preventDefault();
			close(shown);
			return;
		}
		if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End")
			return;
		const keys = [...tabs.keys(), ...(display ? [DISPLAY] : [])].sort((a, b) => a - b);
		const i = keys.indexOf(shown);
		const j = e.key === "Home" ? 0 : e.key === "End" ? keys.length - 1 :
		    (i + (e.key === "ArrowLeft" ? -1 : 1) + keys.length) % keys.length;
		e.preventDefault();
		select(keys[j]!);
		strip(keys[j]!)!.tab.focus();
	});
	opts.add.addEventListener("click", () => open());
	opts.add.title = `New terminal (${opts.prefix} n)`;

	if (opts.display)
		opts.display.panel.inert = true;
	const con = addTab(0);
	select(0, false);
	new ResizeObserver(() => {
		for (const t of tabs.values())
			fitTab(t);
	}).observe(opts.stack);
	update();

	return {
		console: con.term,
		current: () => shown,
		currentTerminal: () => shown === DISPLAY ? lastTerm : shown,
		select,
		open,
		saved,
		reattach,
		close,
		closeAll,
		focus: () => select(shown),
		update,
		setDisplay,
		displayLabel,
		markDisplay,
	};
}
