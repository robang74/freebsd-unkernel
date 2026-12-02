// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Suspend when the tab is hidden, Pause, and the question when the page
// closes, adapted from unkernel's web/src/autosuspend.ts. main.ts wires it
// to the page (visibilitychange, beforeunload, the Pause button); this
// module only decides, so tests/session-logic.ts runs it without a DOM or
// a kernel.
// - Suspend when the tab is hidden (Settings): the page saves the
//   machine's session (snapshot({ commit, hold }), session.ts) and keeps
//   the kernel held at its snapshot point, using nothing, while the tab
//   stays hidden. Shown again with the page still alive, the machine simply
//   goes on (terminals and the guest as they were; nothing reloads) and
//   the saved session, stale from then on, is deleted. A page the browser
//   kills or discards meanwhile lost nothing: the next load resumes the
//   session quietly, with the screen as it was. After AUTO_SUSPEND_HOLD_MS
//   held the hold becomes a stop, which frees the machine's memory; the
//   tab, when shown, then resumes it.
//   A phone or tablet freezes or discards a background tab whenever it
//   likes, and iOS stops a hidden page's scripts within seconds, so a timer
//   there may never fire: on phones and tablets it is on by default and
//   starts at once. On desktops it is off by default: a machine left
//   running in a background tab (a build, a download) is the user's work,
//   and stopping it would be the loss. Turned on there, it starts after
//   AUTO_SUSPEND_DELAY_S hidden.
// - Only a machine worth keeping is suspended or asked about: one the user
//   has typed into or clicked since it booted, or a resumed one.
// - The machine is given up only once its session is stored. A refusal
//   before the copy (a task that does not park, I/O in flight, a stopped
//   process) leaves it running and is tried again while the tab stays
//   hidden, at most AUTO_SUSPEND_TRIES times. A save that fails leaves it
//   running too (SuspendSaveError); it is tried again the next time the
//   tab is hidden, and after AUTO_SUSPEND_SAVE_FAILURES such failures not
//   again in this page load. Shown again before the snapshot started,
//   nothing happens; while it runs, it finishes and then goes on.
// - The question on close (beforeunload; Settings, on by default): asked
//   while such a machine runs or is being saved, not while held (its
//   session is stored). The page's own Reboot, Resume, settings and reset
//   act in place and never unload it, so they are never asked about.
//   Browsers show their own text, only after the user interacted with the
//   page, and mostly not on phones; nothing can be saved from inside it. A
//   user who stays may just want to go on working, so nothing happens by
//   itself: a small notice offers Pause for LEAVE_OFFER_MS.
// - Pause (the Pause button, the prefix and z): the same save and hold,
//   with the tab shown. It stays paused until Continue (or a key typed into
//   a terminal), whether the tab is hidden and shown or not; the tab can be
//   closed meanwhile without a question, and the next load resumes it
//   quietly. After AUTO_SUSPEND_HOLD_MS paused the hold becomes a stop, and
//   the page offers Resume.

/** How long a desktop tab is hidden before it suspends (when turned on), in seconds. */
export const AUTO_SUSPEND_DELAY_S = 30;
/** A refused suspend is tried again this long after, while the tab stays hidden. */
export const AUTO_SUSPEND_RETRY_MS = 1000;
/** Tries per hidden spell. */
export const AUTO_SUSPEND_TRIES = 3;
/** Failed saves after which it stays off for this page load. */
export const AUTO_SUSPEND_SAVE_FAILURES = 2;
/**
 * How long a machine stays held (hidden, or paused) before the hold becomes
 * a stop. Held, it keeps all its memory, which makes a phone more likely to
 * kill the page; stopped, the tab is cheap and a resume takes about a
 * second. Counted by the page's timers, which a frozen page does not run.
 */
export const AUTO_SUSPEND_HOLD_MS = 10 * 60 * 1000;
/**
 * Timers wait while Chrome and Safari ask on leaving, so one this long after
 * the question runs once the user stayed (or, briefly, while a navigation
 * commits). Firefox asks from its parent process: main.ts also waits for
 * the page to have the focus again.
 */
export const LEAVE_STAYED_MS = 500;
/** After the user stayed, the notice that offers Pause shows this long (a key typed into a terminal dismisses it sooner). */
export const LEAVE_OFFER_MS = 9000;

const isCoarse = (): boolean => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
const isMobileUA = (): boolean => typeof navigator !== "undefined" && /Android|iPhone|iPad|Mobi/i.test(navigator.userAgent);
/** A touch device or a mobile user agent. */
export const isMobile = (): boolean => isCoarse() || isMobileUA();

/**
 * The stored Settings switch: true or false once the user set it, null
 * (the device's default) if never. The key "auto" is written as false
 * whether or not the user set it, so only its true counts.
 */
export function autoSuspendChoice(stored: { autoSuspend?: unknown; auto?: unknown }): boolean | null {
	if (typeof stored.autoSuspend === "boolean")
		return stored.autoSuspend;
	return stored.auto === true ? true : null;
}

/** Seconds hidden before it suspends (0: at once), or null: off. */
export function autoSuspendDelay(choice: boolean | null, mobile: boolean): number | null {
	if (!(choice ?? mobile))
		return null;
	return mobile ? 0 : AUTO_SUSPEND_DELAY_S;
}

/** What the page knows when it decides. */
export interface SuspendFacts {
	/** The system runs and can be saved (user space up, not stopped, saving or held). */
	running: boolean;
	/** A Pause or a suspend when hidden is saving now, or holds the machine. */
	suspending: boolean;
	/** The session is saved and the machine held at its snapshot point: nothing to lose. */
	held?: boolean;
	/** Worth keeping: the user's input since boot, or a resumed session. */
	interacted: boolean;
	/** The tab is hidden. */
	hidden: boolean;
}

/** Ask before the page goes away (beforeunload)? */
export function wantLeavePrompt(f: SuspendFacts, enabled: boolean): boolean {
	return enabled && f.interacted && !f.held && (f.running || f.suspending);
}

/** Why the page does not suspend by itself now, or null. */
export function autoSuspendBlocker(f: SuspendFacts, delayS: number | null): string | null {
	if (delayS === null)
		return "off";
	if (!f.hidden)
		return "the tab is shown";
	if (f.held)
		return "paused";
	if (f.suspending)
		return "a suspend is in progress";
	if (!f.running)
		return "the system is not running";
	if (!f.interacted)
		return "nothing to keep: no input since it booted";
	return null;
}

/** The save failed: nothing was stored, and the machine runs on. */
export class SuspendSaveError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SuspendSaveError";
	}
}

export interface AutoSuspendDeps {
	/** Seconds hidden before it starts (0: at once), or null: off (read at each decision). */
	readonly delayS: number | null;
	facts(): SuspendFacts;
	/** Save and hold; resolves "held" once saved and held, rejects if it did not (SuspendSaveError: the save failed). */
	suspend(): Promise<"held" | "stopped">;
	/** Resume the saved session. */
	resume(): void;
	/** End the hold: the machine goes on and the saved session is deleted; false if the machine is gone. */
	continue(): Promise<boolean>;
	/** The hold becomes a stop (the session stays saved). */
	stopHeld(): Promise<void>;
	/** How long a hold lasts while hidden before it becomes a stop (ms). */
	holdMs: number;
	/** A line for the Kernel log. */
	log(msg: string): void;
	/** It gave up: why, for the user (once the tab is shown). */
	failed(msg: string): void;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(t: unknown): void;
}

/**
 * The page's side: hidden() and shown() from visibilitychange, update()
 * when the system starts running, heldEnded() when the kernel ended while
 * held. States: idle, armed (the timer runs), saving, held (saved, the
 * kernel waits at its snapshot point), releasing (going on), done (saved
 * and stopped: shown again, it resumes), off (too many failed saves).
 */
export class AutoSuspend {
	state: "idle" | "armed" | "saving" | "held" | "releasing" | "done" | "off" = "idle";
	#d: AutoSuspendDeps;
	#timer: unknown = null;
	#tries = 0;
	#saveFailures = 0;

	constructor(deps: AutoSuspendDeps) {
		this.#d = deps;
	}

	/**
	 * The tab was hidden. True when a suspend starts now (at once, before a
	 * hidden page may be frozen).
	 */
	hidden(): boolean {
		if (this.state !== "idle")
			return this.state === "saving";
		this.#tries = 0;
		return this.#consider();
	}

	/** The tab is shown again. */
	shown(): void {
		this.#cancelTimer();
		if (this.state === "armed")
			this.state = "idle";
		else if (this.state === "held")
			this.#release();
		else if (this.state === "done") {
			this.state = "idle";
			this.#d.resume();
		}
	}

	/** The system now runs (booted or resumed): a hidden tab is considered. */
	update(): void {
		if (this.state === "idle" && this.#d.facts().hidden) {
			this.#tries = 0;
			this.#consider();
		}
	}

	/** The kernel ended while held: its saved session resumes when shown. */
	heldEnded(): void {
		if (this.state !== "held" && this.state !== "releasing")
			return;
		this.#cancelTimer();
		const releasing = this.state === "releasing";
		this.state = "done";
		this.#d.log("the held system ended; its saved session resumes when the tab is shown");
		if (!releasing && !this.#d.facts().hidden)
			this.shown();
	}

	#release(): void {
		this.state = "releasing";
		const gone = (why: string) => {
			if (this.state !== "releasing" && this.state !== "done")
				return;
			this.state = "idle";
			this.#d.log(`could not go on (${why}); resuming its saved session`);
			this.#d.resume();
		};
		this.#d.continue().then((ok) => {
			if (!ok)
				return gone("the system ended while held");
			this.state = "idle";
			this.#d.log("shown again: the held system goes on");
			if (this.#d.facts().hidden)
				this.hidden();
		}, (e: unknown) => gone((e as Error)?.message ?? String(e)));
	}

	#consider(): boolean {
		const why = autoSuspendBlocker(this.#d.facts(), this.#d.delayS);
		if (why) {
			// Not running: booting (update() reconsiders once it runs), or stopped.
			if (why !== "off" && why !== "the tab is shown" && why !== "the system is not running" && why !== "paused")
				this.#d.log(`not suspending: ${why}`);
			return false;
		}
		if (this.#d.delayS) {
			this.state = "armed";
			this.#timer = this.#d.setTimeout(() => { this.#timer = null; this.#start(); }, this.#d.delayS * 1000);
			return false;
		}
		this.#start();
		return this.state === "saving";
	}

	#start(): void {
		const why = autoSuspendBlocker(this.#d.facts(), this.#d.delayS);
		if (why) {
			this.state = "idle";
			return;
		}
		this.state = "saving";
		this.#tries++;
		this.#d.suspend().then((how) => {
			if (this.state !== "saving")
				return;
			if (how === "stopped") {
				this.state = "done";
				if (!this.#d.facts().hidden)
					this.shown();
				return;
			}
			this.state = "held";
			this.#d.log("saved in the background and held; it goes on when the tab is shown");
			if (!this.#d.facts().hidden) {
				this.#release();
				return;
			}
			this.#timer = this.#d.setTimeout(() => {
				this.#timer = null;
				if (this.state !== "held")
					return;
				this.state = "done";
				this.#d.log(`held ${Math.round(this.#d.holdMs / 60000)} min in the background: stopped; it resumes when the tab is shown`);
				this.#d.stopHeld().catch((x: unknown) => this.#d.log(`stopping the held system failed: ${(x as Error)?.message ?? x}`));
			}, this.#d.holdMs);
		}, (e: unknown) => {
			if (this.state !== "saving")
				return;
			const msg = (e as Error)?.message ?? String(e);
			this.state = "idle";
			const f = this.#d.facts();
			if (!f.running) {
				this.#d.log(`the system ended while it was being suspended: ${msg}`);
				return;
			}
			if (e instanceof SuspendSaveError) {
				if (++this.#saveFailures >= AUTO_SUSPEND_SAVE_FAILURES) {
					this.state = "off";
					this.#d.log(`not suspended: ${msg}; off for this page load after ${this.#saveFailures} failed saves`);
					this.#d.failed(`Not suspended in the background: ${msg}. After ${this.#saveFailures} failed saves it is off until the page is loaded again`);
				} else {
					this.#d.log(`not suspended: ${msg}; tried again the next time the tab is hidden`);
					this.#d.failed(`Not suspended in the background: ${msg}`);
				}
				return;
			}
			if (f.hidden && this.#tries < AUTO_SUSPEND_TRIES) {
				this.#d.log(`refused (${msg}); trying again in ${AUTO_SUSPEND_RETRY_MS} ms`);
				this.state = "armed";
				this.#timer = this.#d.setTimeout(() => { this.#timer = null; this.#start(); }, AUTO_SUSPEND_RETRY_MS);
				return;
			}
			this.#d.log(`refused (${msg})${f.hidden ? `; gave up after ${this.#tries} tries` : ""}; the system runs on`);
			this.#d.failed(`Not suspended in the background: ${msg}`);
		});
	}

	#cancelTimer(): void {
		if (this.#timer !== null)
			this.#d.clearTimeout(this.#timer);
		this.#timer = null;
	}
}

export interface PauseDeps {
	/** Save the session and hold the kernel at its snapshot point; resolves "held", else it stopped; rejects if it did not save (the machine runs on). */
	suspend(): Promise<"held" | "stopped">;
	/** End the hold: the machine goes on and the saved session is deleted; false if the machine is gone. */
	continue(): Promise<boolean>;
	/** The hold becomes a stop (the session stays saved). */
	stopHeld(): Promise<void>;
	/** How long a pause lasts before it becomes a stop (ms). */
	holdMs: number;
	/** The notice that says it is paused, with Continue (true), or none (false). */
	notice(paused: boolean): void;
	/** A line for the Kernel log. */
	log(msg: string): void;
	/** Not saved: why (the machine runs on). */
	failed(msg: string): void;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(t: unknown): void;
}

/**
 * Pause by hand: the same save and hold as AutoSuspend's, with the tab
 * shown. Unlike that hold, showing or hiding the tab does not end it
 * (main.ts does not pass visibilitychange here, and AutoSuspend leaves a
 * held machine alone: autoSuspendBlocker()): only continue() does
 * (Continue, a key typed into a terminal), or the stop after holdMs.
 * States: idle, saving, paused, releasing (going on), stopped (the hold
 * became a stop, or the kernel ended while paused: the session stays
 * saved, and the page offers Resume).
 */
export class Pause {
	state: "idle" | "saving" | "paused" | "releasing" | "stopped" = "idle";
	#d: PauseDeps;
	#timer: unknown = null;

	constructor(deps: PauseDeps) {
		this.#d = deps;
	}

	/** Pause: save the session and hold the machine. */
	pause(): void {
		if (this.state !== "idle")
			return;
		this.state = "saving";
		this.#d.suspend().then((how) => {
			if (this.state !== "saving")
				return; // the kernel ended meanwhile (ended())
			if (how !== "held") {
				this.state = "stopped";
				return;
			}
			this.state = "paused";
			this.#d.notice(true);
			this.#d.log("saved and held; Continue goes on (closed meanwhile, the next load resumes it)");
			const ms = this.#d.holdMs;
			this.#timer = this.#d.setTimeout(() => {
				this.#timer = null;
				if (this.state !== "paused")
					return;
				this.state = "stopped";
				this.#d.notice(false);
				this.#d.log(`paused ${Math.round(ms / 60000)} min: stopped to free its memory; Resume restores it`);
				this.#d.stopHeld().catch((x: unknown) => this.#d.log(`stopping the paused system failed: ${(x as Error)?.message ?? x}`));
			}, ms);
		}, (e: unknown) => {
			if (this.state !== "saving")
				return;
			this.state = "idle";
			const msg = (e as Error)?.message ?? String(e);
			this.#d.log(`not paused: ${msg}`);
			this.#d.failed(msg);
		});
	}

	/** Continue: the machine goes on where it was, and its saved session is deleted. */
	continue(): void {
		if (this.state !== "paused")
			return;
		this.#cancelTimer();
		this.state = "releasing";
		this.#d.notice(false);
		const gone = (why: string) => {
			if (this.state !== "releasing")
				return;
			this.state = "stopped";
			this.#d.log(`could not go on (${why}); its saved session stays`);
		};
		this.#d.continue().then((ok) => {
			if (!ok)
				return gone("the system ended while paused");
			if (this.state === "releasing")
				this.state = "idle";
		}, (e: unknown) => gone((e as Error)?.message ?? String(e)));
	}

	/**
	 * The kernel ended while paused (the stop after holdMs, its worker died)
	 * or while it saved or went on: true if this pause held it (the session
	 * stays saved; the page then offers Resume).
	 */
	ended(): boolean {
		if (this.state === "idle" || this.state === "stopped")
			return this.state === "stopped";
		this.#cancelTimer();
		if (this.state === "paused")
			this.#d.notice(false);
		this.state = "stopped";
		return true;
	}

	/** A new machine runs here (a boot or a resume): nothing is paused. */
	reset(): void {
		this.#cancelTimer();
		if (this.state === "paused")
			this.#d.notice(false);
		this.state = "idle";
	}

	#cancelTimer(): void {
		if (this.#timer !== null)
			this.#d.clearTimeout(this.#timer);
		this.#timer = null;
	}
}
