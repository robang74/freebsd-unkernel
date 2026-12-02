// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Suspend when the tab is hidden (Settings, off by default), adapted from
// unkernel's web/src/autosuspend.ts without its Pause and leave question.
// main.ts wires it to the page (visibilitychange); this module only
// decides, so tests/session-logic.ts runs it without a DOM or a kernel.
// - After the tab has been hidden AUTO_SUSPEND_DELAY_S the page saves the
//   machine's session (snapshot({ commit, hold }), session.ts) and keeps
//   the kernel held at its snapshot point, using nothing, while the tab
//   stays hidden. Shown again, the machine simply goes on (terminals and
//   the guest as they were) and the saved session, stale from then on, is
//   deleted. A page the browser discards meanwhile lost nothing: the next
//   load resumes the session. After AUTO_SUSPEND_HOLD_MS held the hold
//   becomes a stop, which frees the machine's memory; the tab, when shown,
//   then resumes it.
// - It is off by default: a machine left running in a background tab (a
//   build, a download) is the user's work, and stopping it would be the
//   loss. Only a machine worth keeping is suspended: one the user has typed
//   into since it booted, or a resumed one.
// - The machine is given up only once its session is stored. A refusal
//   before the copy (a task that does not park, I/O in flight, a stopped
//   process) leaves it running and is tried again while the tab stays
//   hidden, at most AUTO_SUSPEND_TRIES times. A save that fails leaves it
//   running too (SuspendSaveError); after AUTO_SUSPEND_SAVE_FAILURES such
//   failures it stays off for this page load. Shown again before the
//   snapshot started, nothing happens; while it runs, it finishes and then
//   goes on.

/** How long the tab is hidden before it suspends, in seconds. */
export const AUTO_SUSPEND_DELAY_S = 30;
/** A refused suspend is tried again this long after, while the tab stays hidden. */
export const AUTO_SUSPEND_RETRY_MS = 1000;
/** Tries per hidden spell. */
export const AUTO_SUSPEND_TRIES = 3;
/** Failed saves after which it stays off for this page load. */
export const AUTO_SUSPEND_SAVE_FAILURES = 2;
/** How long a machine stays held in a hidden tab before the hold becomes a stop. */
export const AUTO_SUSPEND_HOLD_MS = 10 * 60 * 1000;

/** What the page knows when it decides. */
export interface SuspendFacts {
	/** The system runs (user space up, not stopped, saving or held). */
	running: boolean;
	/** Worth keeping: the user's input since boot, or a resumed session. */
	interacted: boolean;
	/** The tab is hidden. */
	hidden: boolean;
}

/** Why the page does not suspend by itself now, or null. */
export function autoSuspendBlocker(f: SuspendFacts, delayS: number | null): string | null {
	if (delayS === null)
		return "off";
	if (!f.hidden)
		return "the tab is shown";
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
	/** Seconds hidden before it starts, or null: off (read at each decision). */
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

	/** The tab was hidden. */
	hidden(): void {
		if (this.state !== "idle")
			return;
		this.#tries = 0;
		this.#consider();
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

	#consider(): void {
		const why = autoSuspendBlocker(this.#d.facts(), this.#d.delayS);
		if (why) {
			if (why !== "off" && why !== "the tab is shown" && why !== "the system is not running")
				this.#d.log(`not suspending: ${why}`);
			return;
		}
		this.state = "armed";
		this.#timer = this.#d.setTimeout(() => { this.#timer = null; this.#start(); }, this.#d.delayS! * 1000);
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
				} else
					this.#d.log(`not suspended: ${msg}; tried again the next time the tab is hidden`);
				return;
			}
			if (f.hidden && this.#tries < AUTO_SUSPEND_TRIES) {
				this.#d.log(`refused (${msg}); trying again in ${AUTO_SUSPEND_RETRY_MS} ms`);
				this.state = "armed";
				this.#timer = this.#d.setTimeout(() => { this.#timer = null; this.#start(); }, AUTO_SUSPEND_RETRY_MS);
				return;
			}
			this.#d.log(`refused (${msg}); the system runs on`);
		});
	}

	#cancelTimer(): void {
		if (this.#timer !== null)
			this.#d.clearTimeout(this.#timer);
		this.#timer = null;
	}
}
