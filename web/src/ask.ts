// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// What a guest's command asks of the user (download.ts: Save; open.ts:
// Open tab), in #ask over the terminals: one question at a time, in the
// order asked, answered by a click only. The guest is untrusted: its words
// (a file name, a URL) are shown as text only, and nothing it asks for
// happens without the click. A question whose `signal` aborts (its guest
// process ended) is taken down, or never shown, and answers false. Its
// buttons take clicks only after ARM_MS, so the second click of a double
// click on one question does not answer the next.

export interface Question {
	/** The question, with the guest's name or URL in it. */
	text: string;
	/** Shown under it in a code font (a URL), when given. */
	detail?: string;
	/** The buttons: yes and no. */
	ok: string;
	no: string;
}

/** How long a shown question's buttons stay disabled, in ms. */
const ARM_MS = 600;

const $ = (id: string) => document.getElementById(id)!;
let turn: Promise<void> = Promise.resolve();
/** The shown question's answer. */
let answer: ((ok: boolean) => void) | null = null;

/** Ask `q`: true once the user clicked its ok button. In that click's task, so a download or a tab may start. */
export function ask(q: Question, signal: AbortSignal): Promise<boolean> {
	const before = turn;
	let done = () => {};
	turn = new Promise((r) => { done = r; });
	return new Promise<boolean>((resolve) => {
		let shown = false, ended = false;
		const finish = (ok: boolean) => {
			if (ended)
				return;
			ended = true;
			signal.removeEventListener("abort", gone);
			resolve(ok);
			if (!shown)
				return;
			answer = null;
			$("ask").hidden = true;
			done();
		};
		// While it waits its turn, too: an abort answers it at once.
		const gone = () => finish(false);
		signal.addEventListener("abort", gone, { once: true });
		void before.then(() => {
			if (ended)
				return done();
			shown = true;
			$("ask-text").textContent = q.text;
			$("ask-detail").textContent = q.detail ?? "";
			$("ask-detail").hidden = !q.detail;
			const ok = $("ask-ok") as HTMLButtonElement, no = $("ask-no") as HTMLButtonElement;
			ok.textContent = q.ok;
			no.textContent = q.no;
			ok.disabled = no.disabled = true;
			setTimeout(() => { if (answer === finish) ok.disabled = no.disabled = false; }, ARM_MS);
			answer = finish;
			$("ask").hidden = false;
		});
		if (signal.aborted)
			finish(false);
	});
}

/** The buttons answer the shown question from now on. */
export function setupAsk(focus: () => void): void {
	const click = (ok: boolean) => {
		answer?.(ok);
		focus();
	};
	$("ask-ok").addEventListener("click", () => click(true));
	$("ask-no").addEventListener("click", () => click(false));
}
