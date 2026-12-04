// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Files from the guest saved on the host: the page's host command
// kw-download (unkernel's js/core/commands.ts, which main.ts adds; kwcmd in
// the guest), which the guest's `download FILE...` (distro/usr/bin/download)
// runs once per file as `kw-download NAME SIZE < FILE`; SIZE may be left
// out (a pipe). One file at a time: the others wait, their stdin unread.
// A SIZE over CAP is refused before a byte is read; the bytes are read into
// a Blob, a MiB at a time (at most SIZE, or CAP without one), and must be
// SIZE; then the question (ask.ts) "Save this file from the guest
// (SIZE)?", with NAME on a line of its own (a name cannot reword the
// question): Save hands the
// Blob to the browser as a download named NAME in that click (exit 0);
// Discard, Cancel in the Transfers panel or the guest process ending drop
// it (exit 1, with a line on stderr). NAME is made a plain name as an
// upload's is (upload.ts safeName()); the browser sanitizes it further and
// picks the folder. transfers.ts keeps the record.
import type { HostCommandContext } from "../../unkernel/js/core/commands.ts";
import { ask } from "./ask.ts";
import { bytes } from "./system-panel.ts";
import { begin, cut, drawSoon, update } from "./transfers.ts";
import { safeName } from "./upload.ts";

/** The host command's name (distro/usr/bin/download runs it). */
export const DOWNLOAD_COMMAND = "kw-download";
/** The largest file saved: it is held by the page until Save. */
export const CAP = 256 << 20;
/** The Blob's parts: one per MiB, whatever the guest's frames were. */
const CHUNK = 1 << 20;

let turn: Promise<void> = Promise.resolve();

/** A line on the guest process's stderr; 1, its exit status. */
async function fail(ctx: HostCommandContext, msg: string): Promise<number> {
	const w = ctx.stderr.getWriter();
	try {
		await w.write(`download: ${msg}\n`);
	} catch {
		// The guest process is gone.
	} finally {
		w.releaseLock();
	}
	return 1;
}

/** The handler of kw-download (see the top). */
export async function downloadCommand(ctx: HostCommandContext): Promise<number> {
	const [arg, sizeArg, ...extra] = ctx.args;
	if (arg === undefined || extra.length)
		return fail(ctx, "usage: kw-download NAME [SIZE] < FILE");
	if (sizeArg !== undefined && !/^\d{1,15}$/.test(sizeArg))
		return fail(ctx, `${cut(sizeArg)}: not a size`);
	const name = safeName(arg);
	const size = sizeArg === undefined ? -1 : Number(sizeArg);
	if (size > CAP) {
		const t = begin(name, size, true);
		t.state = "failed";
		t.error = `larger than ${bytes(CAP)} (${bytes(size)}): not saved`;
		update(t);
		return fail(ctx, `${name}: ${t.error}`);
	}
	const before = turn;
	let done = () => {};
	turn = new Promise((r) => { done = r; });
	try {
		await before;
		if (ctx.signal.aborted)
			return 1;
		return await save(ctx, name, size);
	} finally {
		done();
	}
}

async function save(ctx: HostCommandContext, name: string, size: number): Promise<number> {
	const t = begin(name, Math.max(size, 0), true);
	// Cancel in the panel, or the guest process gone.
	const stop = AbortSignal.any([ctx.signal, t.abort.signal]);
	const end = (state: "done" | "failed" | "cancelled" | "discarded", error?: string) => {
		t.state = state;
		t.error = error;
		update(t);
	};
	const max = size < 0 ? CAP : size;
	const parts: Blob[] = [];
	const buf = new Uint8Array(CHUNK);
	let n = 0, fill = 0, why = "";
	const r = ctx.stdin.getReader();
	const halt = () => { r.cancel().catch(() => {}); };
	stop.addEventListener("abort", halt, { once: true });
	try {
		for (let c = await r.read(); !c.done && !stop.aborted; c = await r.read()) {
			n += c.value.length;
			if (n > max) {
				why = size < 0 ? `larger than ${bytes(CAP)}: not saved` : `more than its ${size} bytes`;
				break;
			}
			for (let b = c.value; b.length; ) {
				const k = Math.min(b.length, CHUNK - fill);
				buf.set(b.subarray(0, k), fill);
				fill += k;
				b = b.subarray(k);
				if (fill === CHUNK) {
					parts.push(new Blob([buf]));
					fill = 0;
				}
			}
			t.done = n;
			drawSoon();
		}
	} catch (e) {
		why = (e as Error)?.message ?? String(e);
	} finally {
		stop.removeEventListener("abort", halt);
		r.releaseLock();
	}
	if (!why && !stop.aborted && size >= 0 && n !== size)
		why = `got ${n} of ${size} bytes`;
	if (why) {
		end("failed", cut(why));
		return fail(ctx, `${name}: ${why}`);
	}
	if (stop.aborted) {
		end("cancelled");
		return fail(ctx, `${name}: cancelled`);
	}
	parts.push(new Blob([buf.subarray(0, fill)]));
	const blob = new Blob(parts, { type: "application/octet-stream" });
	parts.length = 0;
	t.total = n;
	t.state = "asking";
	update(t);
	const ok = await ask({ text: `Save this file from the guest (${bytes(n)})?`, detail: name, ok: "Save", no: "Discard" }, stop);
	if (!ok || stop.aborted) {
		end("discarded");
		return fail(ctx, `${name}: discarded`);
	}
	// Still in the Save click's task: the browser takes it as the user's.
	const a = document.createElement("a");
	a.href = URL.createObjectURL(blob);
	a.download = name;
	a.rel = "noopener";
	document.body.append(a);
	a.click();
	a.remove();
	// The browser has read it by then.
	setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
	end("done");
	return 0;
}
