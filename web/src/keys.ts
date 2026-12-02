// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The terminal tabs' keyboard shortcuts, adapted from unkernel's
// web/src/keys.ts:
// - the prefix: Ctrl-A as in GNU screen, then a key: 0 or t the console,
//   1 to 9 that terminal, w the Display tab, n or c a new terminal, x
//   close the current one,
//   and the page's own keys (installShortcuts()' `more`: z pauses).
//   Ctrl-A twice sends one Ctrl-A on to the guest (sh's and readline's
//   start of line, or a screen or tmux in the guest); a held Ctrl-A's
//   repeats go to the guest as they are. On Apple devices the prefix is
//   Cmd-J instead (twice only disarms it), so Ctrl-A always goes to the
//   guest; another Cmd key or Ctrl-A while it is armed disarms it and does
//   what it does otherwise. Escape, or a key bound to nothing, disarms it;
//   the top bar shows it while it is armed;
// - Ctrl-Shift-0 to Ctrl-Shift-9 switch without the prefix (terminals send
//   nothing for them, and browsers do not use them).
// Nothing is taken while a dialog or the menu is open; leaving the window
// or a click disarms the prefix. The listener is on window in the capture
// phase, so the terminal never sees a key the shortcuts took.
import { DISPLAY, type Terminals } from "./terminals.ts";

/** macOS, iOS, iPadOS: Cmd-J is the prefix. */
export const APPLE = /mac|iphone|ipad|ipod|ios/i.test(
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform || navigator.userAgent);
/** The prefix as the page shows it. */
export const PREFIX = APPLE ? "\u2318J" : "Ctrl-A";
const PREFIX_SHORT = APPLE ? "\u2318J" : "^A";

const isCtrlA = (e: KeyboardEvent) => e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.code === "KeyA";
/** By the letter typed (Dvorak's Cmd-H is on KeyJ), by the code on a layout without Latin letters. */
const isCmdJ = (e: KeyboardEvent) => e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey &&
    (/^[a-z]$/i.test(e.key) ? e.key.toLowerCase() === "j" : e.code === "KeyJ");
const isPrefix = APPLE ? isCmdJ : isCtrlA;

function swallow(e: KeyboardEvent) {
	e.preventDefault();
	e.stopImmediatePropagation();
}

/** What a key after the prefix does; false when it is bound to nothing. */
function runKey(t: Terminals, key: string, more: Record<string, () => void>): boolean {
	if (Object.hasOwn(more, key))
		more[key]!();
	else if (key === "0" || key === "t")
		t.select(0);
	else if (/^[1-9]$/.test(key))
		t.select(Number(key));
	else if (key === "w")
		t.select(DISPLAY);
	else if (key === "n" || key === "c")
		t.open();
	else if (key === "x")
		t.close(t.current());
	else
		return false;
	return true;
}

/** Take the shortcuts; `indicator` is shown while the prefix is armed; `more` binds further keys after the prefix. */
export function installShortcuts(t: Terminals, indicator: HTMLElement, more: Record<string, () => void> = {}): void {
	let armed = false;
	indicator.textContent = PREFIX_SHORT;
	const arm = (on: boolean) => {
		armed = on;
		indicator.hidden = !on;
	};

	window.addEventListener("blur", () => arm(false));
	window.addEventListener("pointerdown", () => arm(false), true);
	window.addEventListener("keydown", (e) => {
		if (document.querySelector("dialog[open], :popover-open")) {
			arm(false);
			return;
		}
		if (armed) {
			if (["Control", "Shift", "Alt", "Meta"].includes(e.key))
				return;
			if (APPLE && isPrefix(e)) {
				// Cmd-J is never the guest's: it only disarms.
				swallow(e);
				if (!e.repeat)
					arm(false);
				return;
			}
			arm(false);
			// Ctrl-A Ctrl-A: this one goes through to the guest.
			if (isPrefix(e))
				return;
			// On Apple devices a Cmd key or Ctrl-A is no command key:
			// handled below, as without the prefix.
			if (!(APPLE && (e.metaKey || isCtrlA(e)))) {
				swallow(e);
				runKey(t, e.key, more);
				return;
			}
		}
		if (isPrefix(e) && (APPLE || !e.repeat)) {
			swallow(e);
			if (!e.repeat)
				arm(true);
			return;
		}
		if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
			const digit = /^Digit([0-9])$/.exec(e.code);
			if (digit) {
				swallow(e);
				if (!e.repeat)
					t.select(Number(digit[1]));
			}
		}
	}, true);
}
