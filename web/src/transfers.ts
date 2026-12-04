// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Files from the host into the guest's ~/Downloads (upload.ts), as
// unkernel's page has it (web/src/drop.ts, transfers.ts, Transfers.tsx),
// and the record of both ways (download.ts saves the guest's files):
// - files dropped anywhere on the page but a Wayland app's surface (wland's
//   drag and drop bridge has those: the app gets them as text/uri-list once
//   uploadFiles() put them in the guest, wayland.ts) and a file input;
// - files pasted (the clipboard's files; its text stays the terminal's);
// - Send files... in the Transfers panel (a file picker).
// Every other drop is cancelled: the browser would open the dropped file or
// link in this tab, over the running machine. A folder is not copied (its
// read fails: unkernel's rule).
// The record: in memory, the active uploads and the last RECENT finished
// ones, shown in the Transfers panel (#transfers: Now with a bar, the rate
// and Cancel; Recent with where each went, errors in red; Clear and Send
// files...) and on its button (#transfers-open: the share done while one
// runs, then a tick or "!" until the panel is opened). A download is in Now
// while its bytes come and while it waits for Save, then in Recent as
// saved, discarded or failed. Names and messages the guest prints are shown
// as text only, and cut to SHOWN characters.
import type { KernelHandle } from "../../unkernel/js/core/instance.ts";
import { bytes } from "./system-panel.ts";
import { cleanStale, uploadFile } from "./upload.ts";

/** Finished transfers kept. */
const RECENT = 20;
/** The most characters of a guest's path or message shown. */
const SHOWN = 512;
/** How often the panel and the button are redrawn while bytes move, in ms. */
const DRAW_MS = 250;

export interface TransfersHooks {
	/** The running kernel, when files can go into it (user space runs, not paused). */
	vm(): KernelHandle | null;
	/** A Wayland app's surface is at `el` (its drops are wland's). */
	appAt(el: Element): boolean;
	/** A short message for the user (an upload finished or failed). */
	notify(text: string): void;
	log(line: string): void;
}

export interface Transfer {
	name: string;
	/** From the guest to the host (download.ts). */
	out: boolean;
	/** 0: not known yet (a download from a pipe). */
	total: number;
	done: number;
	started: number;
	/** "asking": a download waits for Save or Discard. */
	state: "active" | "asking" | "done" | "failed" | "cancelled" | "discarded";
	/** Where it went (finished), or why it failed. */
	where?: string;
	error?: string;
	abort: AbortController;
}

const list: Transfer[] = [];
let seen = true;
let hooks: TransfersHooks;
let drawTimer: ReturnType<typeof setTimeout> | undefined;
// Each kernel's removal of the uploads cut short (upload.ts), before its first.
const cleaned = new WeakMap<KernelHandle, Promise<void>>();

const $ = (id: string) => document.getElementById(id)!;
export const cut = (s: string) => (s.length > SHOWN ? `${s.slice(0, SHOWN)}...` : s);
const running = (t: Transfer) => t.state === "active" || t.state === "asking";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
	const e = document.createElement(tag);
	e.className = cls;
	if (text !== undefined)
		e.textContent = text;
	return e;
}

function item(t: Transfer): HTMLElement {
	const row = el("li", `tr-item ${t.state}`);
	row.append(el("span", "tr-name", t.name));
	if (running(t)) {
		const cancel = el("button", "tr-cancel", "Cancel");
		cancel.type = "button";
		cancel.addEventListener("click", () => t.abort.abort());
		if (t.state === "asking") {
			row.append(el("span", "hint", `${bytes(t.total)}, waiting for Save or Discard over the terminals`), cancel);
			return row;
		}
		const bar = el("progress", "tr-bar");
		// A download from a pipe: no total, a bar without a value.
		if (t.total) {
			bar.max = t.total;
			bar.value = t.done;
		}
		const s = (performance.now() - t.started) / 1000;
		const rate = s > 0.5 ? `, ${bytes(t.done / s)}/s` : "";
		row.append(bar, el("span", "hint", `${bytes(t.done)}${t.total ? ` of ${bytes(t.total)}` : ""}${rate}`), cancel);
	} else {
		if (t.where)
			row.append(el("code", "tr-where", t.where));
		if (t.error)
			row.append(el("span", "tr-error", t.error));
		else if (t.state === "done" && t.out)
			row.append(el("span", "hint", `${bytes(t.total)}, saved on this computer`));
		else if (t.state !== "done")
			row.append(el("span", "hint", t.state));
	}
	return row;
}

function draw(): void {
	clearTimeout(drawTimer);
	drawTimer = undefined;
	const active = list.filter(running);
	const ended = list.filter((t) => !running(t)).reverse();
	$("tr-now").replaceChildren(...active.map(item));
	$("tr-recent").replaceChildren(...ended.map(item));
	$("tr-now-head").hidden = !active.length;
	$("tr-recent-head").hidden = !ended.length;
	$("tr-empty").hidden = list.length > 0;
	const badge = $("transfers-badge");
	const total = active.reduce((n, t) => n + t.total, 0), done = active.reduce((n, t) => n + t.done, 0);
	const last = ended[0];
	badge.className = "badge";
	if (active.length)
		badge.textContent = `${total ? Math.floor((done / total) * 100) : 0}%`;
	else if (!seen && last) {
		badge.textContent = last.state === "done" ? "\u2713" : "!";
		badge.classList.toggle("err", last.state === "failed");
	} else
		badge.textContent = "";
	badge.hidden = !badge.textContent;
}

/** Redraw shortly (bytes moved). */
export function drawSoon(): void {
	drawTimer ??= setTimeout(draw, DRAW_MS);
}

/** A transfer starts: in Now from here. */
export function begin(name: string, total: number, out: boolean): Transfer {
	const t: Transfer = { name, out, total, done: 0, started: performance.now(), state: "active", abort: new AbortController() };
	list.push(t);
	seen = false;
	draw();
	return t;
}

/** `t` changed its state: shown as it is, and Recent keeps the last RECENT. */
export function update(t: Transfer): void {
	const ended = list.filter((x) => !running(x));
	if (!running(t) && ended.length > RECENT)
		list.splice(list.indexOf(ended[0]!), 1);
	draw();
}

/** Put `files` into ~/Downloads in the guest; resolves the absolute paths of those that got there. */
export async function uploadFiles(files: readonly File[]): Promise<string[]> {
	const vm = hooks.vm();
	if (!files.length)
		return [];
	if (!vm) {
		hooks.notify("Files can be copied in once the system is running");
		return [];
	}
	const t = begin(files.length === 1 ? files[0]!.name : `${files.length} files`, files.reduce((n, f) => n + f.size, 0), false);
	const paths: string[] = [];
	let failed: Error | null = null;
	if (!cleaned.has(vm))
		cleaned.set(vm, cleanStale(vm));
	await cleaned.get(vm);
	for (const f of files) {
		if (t.abort.signal.aborted)
			break;
		const before = t.done;
		try {
			paths.push(await uploadFile(vm, f, {
				signal: t.abort.signal,
				onBytes: (sent) => { t.done = before + sent; drawSoon(); },
			}));
		} catch (e) {
			failed ??= e as Error;
			hooks.log(`[page] transfer: ${(e as Error)?.message ?? e}`);
		}
		t.done = before + f.size;
	}
	const dir = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
	t.where = paths.length ? cut(paths.length === 1 ? paths[0]! : dir(paths[0]!)) : undefined;
	if (t.abort.signal.aborted)
		t.state = "cancelled";
	else if (failed) {
		t.state = "failed";
		const msg = cut(failed.message);
		t.error = paths.length ? `${files.length - paths.length} of ${files.length} not copied: ${msg}` : msg;
		hooks.notify(`Not copied: ${msg}`);
	} else {
		t.state = "done";
		hooks.notify(`${t.name} copied to ${t.where}`);
	}
	if (paths.length)
		hooks.log(`[page] transfer: ${paths.join(", ")}`);
	update(t);
	return paths;
}

/** A drag that is not the page's: over an app's surface, a file input, or text over a text field. */
function own(ev: DragEvent): boolean {
	const e = ev.target instanceof Element ? ev.target : null;
	const files = !!ev.dataTransfer?.types.includes("Files");
	return !!e && (hooks.appAt(e) || !!e.closest(files ? 'input[type="file"]' : "input, textarea, select, [contenteditable]"));
}

function onOver(ev: DragEvent): void {
	const dt = ev.dataTransfer;
	if (!dt || own(ev))
		return;
	ev.preventDefault();
	dt.dropEffect = dt.types.includes("Files") && hooks.vm() ? "copy" : "none";
}

function onDrop(ev: DragEvent): void {
	const dt = ev.dataTransfer;
	if (!dt || own(ev))
		return;
	ev.preventDefault();
	void uploadFiles([...dt.files]);
}

function onPaste(ev: ClipboardEvent): void {
	const dt = ev.clipboardData;
	const e = ev.target instanceof Element ? ev.target : null;
	if (!dt || e?.closest('input:not([type="file"]), [contenteditable]'))
		return;
	// As unkernel's wayland/paste.ts: macOS gives a copied file's name as
	// text too; other text that comes with files (a spreadsheet's, with a
	// picture of itself) is text, for the terminal or the app.
	const files = [...dt.files], text = dt.getData("text/plain");
	if (!files.length || (text && text.trim().split(/\r?\n|\r/).join("\n") !== files.map((f) => f.name).join("\n")))
		return;
	ev.preventDefault();
	ev.stopPropagation();
	void uploadFiles(files);
}

/** The page takes the host's drags, pasted files and the panel from now on. */
export function setupTransfers(h: TransfersHooks): void {
	hooks = h;
	const dialog = $("transfers") as HTMLDialogElement, input = $("tr-input") as HTMLInputElement;
	$("transfers-open").addEventListener("click", () => {
		seen = true;
		draw();
		dialog.showModal();
	});
	dialog.addEventListener("close", () => { seen = true; draw(); });
	$("tr-send").addEventListener("click", () => input.click());
	input.addEventListener("change", () => {
		const files = [...(input.files ?? [])];
		input.value = "";
		seen = true;
		void uploadFiles(files).then(() => { if (dialog.open) { seen = true; draw(); } });
	});
	$("tr-clear").addEventListener("click", () => {
		for (let i = list.length - 1; i >= 0; i--)
			if (!running(list[i]!))
				list.splice(i, 1);
		draw();
	});
	addEventListener("dragenter", onOver, true);
	addEventListener("dragover", onOver, true);
	addEventListener("drop", onDrop, true);
	addEventListener("paste", onPaste, true);
	draw();
}
