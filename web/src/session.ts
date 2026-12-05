// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The suspended session, adapted from unkernel's web/src/session.ts.
// Suspend (main.ts) saves the running machine with the SDK's
// snapshot({ commit }) and keeps it here, in the IndexedDB database
// "fbsd-unkernel:session": "meta" (small: what a resume must match, and
// what it shows again) and "bytes" (the encoded snapshot, a Blob) are
// written in one strict transaction and deleted together. The kernel waits
// at its snapshot point while that transaction runs and stops only once it
// committed, so a save that fails (no room, an aborted transaction) leaves
// the machine running and the earlier record as it was.
// - The record belongs to the data disk: only the tab that holds the disk's
//   Web Lock saves, resumes or deletes it (resumePlan()). A tab without the
//   lock boots without the disk and leaves the record alone, since it may
//   be the session of the tab that has the disk, suspended in place.
// - A resume must match the root image (Minimal or Desktop, distro.ts), the
//   memory size, the network setting and GPU
//   acceleration (sessionMismatch(); gpuOn()); the SDK refuses a snapshot of another kernel build,
//   another root image (its URLs, named by content hash, are its identity)
//   and a data disk written since the save (createKernel({ restore })).
//   Either way the record is deleted and the machine boots cold.
// - Nothing here touches the DOM, and the IndexedDB calls are made only by
//   the functions that store, so tests/session-logic.ts runs the decisions
//   in Node.
import { encodeSnapshot, decodeSnapshot, type KernelSnapshot } from "../../unkernel/js/core/snapshot.ts";
import { distroLabel, type RootRecord } from "./distro.ts";

const DB = "fbsd-unkernel:session";
/** The console's screen kept: its last characters, from a line start. */
export const SCREEN_MAX = 65536;
const STORE = "session";

/** A terminal tab whose detachable session is in the snapshot. */
export interface SavedTerminal {
	/** Its tab's number, 1 to 9. */
	n: number;
	/** Its session id (Pty.sessionId, KernelSnapshot.ttys). */
	id: string;
}

/** What a resume must match, and what it shows again. */
export interface SessionMeta {
	/** Date.now() when it was saved. */
	saved: number;
	/** The kernel build that saved it (KernelSnapshot.fingerprint); the SDK refuses another. */
	fingerprint: string;
	/** The root image it ran on (distro.ts; a record without it is from a page that had Minimal only). */
	distro: string;
	memoryMiB: number;
	/** The network was on (a restore needs the same devices). */
	net: boolean;
	/** The GPU was on (a record without it is from a page that had none). */
	gpu: boolean;
	/** Encoded size in bytes. */
	bytes: number;
	/** What the console showed last, from a line start (ScreenTail). */
	screen: string;
	/** The terminal tabs to attach again, in their numbers' order. */
	terminals: SavedTerminal[];
	/** The tab shown at the save (0: the console). */
	shown: number;
	/**
	 * The root image it ran on (distro.ts rootRecord()), so that a deploy
	 * with another image resumes it on its own while the store has it;
	 * read back through savedRoot(). None from an older page.
	 */
	root?: RootRecord;
}

/** This load's machine, as a record must match it. */
export interface SessionHere {
	/** This tab holds the data disk's lock and keeps changes (Settings). */
	owned: boolean;
	distro: string;
	memoryMiB: number;
	net: boolean;
	gpu: boolean;
}

/** GPU acceleration's setting before the user sets it: on, as unkernel.dev's guest GL. */
export const GPU_DEFAULT = true;

/**
 * Why this page cannot have GPU acceleration, or null (unkernel's
 * glBlocker()): the renderer runs on a WebGL2 context of the page's thread
 * (OffscreenCanvas); whether the browser then gives one shows at the
 * guest's first GL use.
 */
export function gpuBlocker(g: object = globalThis): string | null {
	const w = g as { OffscreenCanvas?: unknown; WebGL2RenderingContext?: unknown };
	return typeof w.OffscreenCanvas === "function" && typeof w.WebGL2RenderingContext === "function" ? null :
	    "this browser has no WebGL2 on the page's thread (OffscreenCanvas)";
}

/**
 * GPU acceleration for this load: ?gpu=0 or ?gpu=1 (`param`), else the
 * setting; never where blocked. A setting the user never set (null)
 * follows the saved session (`saved`, its record's gpu), so a session
 * saved under another default resumes; with none it is GPU_DEFAULT.
 */
export function gpuOn(setting: boolean | null, param: string | null, blocked: string | null, saved?: boolean): boolean {
	return !blocked && (param === "0" ? false : param === "1" ? true : setting ?? saved ?? GPU_DEFAULT);
}

/** The terminals a snapshot can attach again: open tabs whose session the snapshot lists. */
export function savedTerminals(open: readonly SavedTerminal[], ttys: readonly { id: string }[] | undefined): SavedTerminal[] {
	const ids = new Set((ttys ?? []).map((t) => t.id));
	return open.filter((t) => ids.has(t.id)).sort((a, b) => a.n - b.n);
}

/** Build the record for a snapshot (its encoded size is known once encoded). */
export function sessionMeta(snap: KernelSnapshot, bytes: number, page: { distro: string; root?: RootRecord; net: boolean; gpu: boolean; screen: string; terminals: readonly SavedTerminal[]; shown: number }, now = Date.now()): SessionMeta {
	const terminals = savedTerminals(page.terminals, snap.ttys);
	return {
		saved: now,
		fingerprint: snap.fingerprint,
		distro: page.distro,
		memoryMiB: snap.memory.byteLength / 1048576,
		net: page.net,
		gpu: page.gpu,
		bytes,
		screen: page.screen,
		terminals,
		shown: terminals.some((t) => t.n === page.shown) ? page.shown : 0,
		...(page.root ? { root: page.root } : {}),
	};
}

/** `m` as read back, if it has the shape this page writes; else null (another version's, or damaged). */
export function checkMeta(m: unknown): SessionMeta | null {
	if (!m || typeof m !== "object")
		return null;
	const r = m as Record<string, unknown>;
	if (typeof r.saved !== "number" || typeof r.fingerprint !== "string" ||
	    typeof r.memoryMiB !== "number" || typeof r.net !== "boolean" ||
	    typeof r.bytes !== "number" || typeof r.screen !== "string" ||
	    !Number.isInteger(r.shown) || (r.shown as number) < 0 || (r.shown as number) > 9 ||
	    !Array.isArray(r.terminals) || (r.screen as string).length > SCREEN_MAX ||
	    ![r.saved, r.memoryMiB, r.bytes].every((v) => Number.isFinite(v)))
		return null;
	const terminals: SavedTerminal[] = [];
	for (const t of r.terminals as unknown[]) {
		const o = t as Record<string, unknown> | null;
		if (!o || !Number.isInteger(o.n) || (o.n as number) < 1 || (o.n as number) > 9 ||
		    typeof o.id !== "string" || o.id.length === 0 || o.id.length > 64 ||
		    terminals.some((x) => x.n === o.n))
			return null;
		terminals.push({ n: o.n as number, id: o.id });
	}
	if ((r.gpu !== undefined && typeof r.gpu !== "boolean") ||
	    (r.distro !== undefined && (typeof r.distro !== "string" || !/^[a-z0-9-]{1,32}$/.test(r.distro))))
		return null;
	if (r.root !== undefined && (!r.root || typeof r.root !== "object"))
		return null;
	const { root, ...rest } = r;
	return { ...(rest as unknown as SessionMeta), ...(root ? { root: root as RootRecord } : {}), distro: (r.distro as string | undefined) ?? "minimal", gpu: r.gpu === true, terminals };
}

/** Why `m` cannot resume here (the record is then deleted), or null. */
export function sessionMismatch(m: SessionMeta, here: SessionHere): string | null {
	if (m.distro !== here.distro)
		return `it was saved on the ${distroLabel(m.distro)} image, this load boots ${distroLabel(here.distro)}`;
	if (m.memoryMiB !== here.memoryMiB)
		return `it was saved with ${m.memoryMiB} MB of memory, Settings now say ${here.memoryMiB} MB`;
	if (m.net !== here.net)
		return `it was saved with the network ${m.net ? "on" : "off"}`;
	if (m.gpu !== here.gpu)
		return `it was saved with GPU acceleration ${m.gpu ? "on" : "off"}`;
	return null;
}

/**
 * What a load does with the saved record: resume it, or boot cold and, with
 * `discard`, delete it for that reason. A tab without the data disk leaves
 * it alone (it is the disk owner's to resume or judge).
 */
export function resumePlan(m: SessionMeta | null, here: SessionHere): { resume: boolean; discard: string | null } {
	if (!m || !here.owned)
		return { resume: false, discard: null };
	const why = sessionMismatch(m, here);
	return why ? { resume: false, discard: why } : { resume: true, discard: null };
}

/**
 * What the console showed, to show again on resume: the last `max`
 * characters, from a line start.
 */
export class ScreenTail {
	#chunks: string[] = [];
	#length = 0;
	readonly max: number;
	constructor(max = SCREEN_MAX) {
		this.max = max;
	}
	push(t: string): void {
		this.#chunks.push(t);
		this.#length += t.length;
		while (this.#length - this.#chunks[0]!.length >= this.max)
			this.#length -= this.#chunks.shift()!.length;
	}
	clear(): void {
		this.#chunks = [];
		this.#length = 0;
	}
	text(): string {
		const all = this.#chunks.join("");
		if (all.length <= this.max)
			return all;
		const from = all.indexOf("\n", all.length - this.max);
		return from < 0 ? all.slice(-this.max) : all.slice(from + 1);
	}
}

const reqP = <T>(r: IDBRequest<T>): Promise<T> =>
	new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const r = indexedDB.open(DB, 1);
		r.onupgradeneeded = () => { r.result.createObjectStore(STORE); };
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
	});
}

/** One transaction, settled once it completed; `signal` aborts it (nothing of it is kept). */
async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => Promise<T> | T, signal?: AbortSignal): Promise<T> {
	const db = await openDb();
	let tx: IDBTransaction | undefined;
	const abort = () => { try { tx?.abort(); } catch { /* finished already */ } };
	try {
		signal?.throwIfAborted();
		tx = db.transaction(STORE, mode, mode === "readwrite" ? { durability: "strict" } : undefined);
		const t = tx;
		const done = new Promise<void>((resolve, reject) => {
			t.oncomplete = () => resolve();
			t.onerror = t.onabort = () => reject(t.error ?? (signal?.aborted ? signal.reason : new DOMException("IndexedDB transaction aborted", "AbortError")));
		});
		done.catch(() => {});
		signal?.addEventListener("abort", abort, { once: true });
		const r = await fn(t.objectStore(STORE));
		await done;
		return r;
	} finally {
		signal?.removeEventListener("abort", abort);
		db.close();
	}
}

/** The saved record's meta, or null (none, another version's, or no IndexedDB). */
export async function sessionInfo(): Promise<SessionMeta | null> {
	if (typeof indexedDB === "undefined")
		return null;
	return checkMeta(await run("readonly", (s) => reqP(s.get("meta"))));
}

/** The saved snapshot, decoded. */
export async function loadSession(): Promise<KernelSnapshot> {
	const b = await run("readonly", (s) => reqP(s.get("bytes")));
	if (!(b instanceof Blob))
		throw new Error("the saved session has no snapshot data");
	return decodeSnapshot(new Uint8Array(await b.arrayBuffer()));
}

/**
 * Encode and keep `snap`, replacing any saved session, in one transaction;
 * resolves with the record once it committed. `signal` aborts it.
 */
export async function saveSession(snap: KernelSnapshot, page: Parameters<typeof sessionMeta>[2], signal?: AbortSignal): Promise<SessionMeta> {
	const bytes = encodeSnapshot(snap);
	const blob = new Blob([bytes as Uint8Array<ArrayBuffer>]);
	const meta = sessionMeta(snap, bytes.length, page);
	await run("readwrite", (s) => {
		s.put(blob, "bytes");
		s.put(meta, "meta");
	}, signal);
	return meta;
}

/** Forget the saved session; with `saved`, only if it is still the one saved then. */
export async function clearSession(saved?: number): Promise<void> {
	if (typeof indexedDB === "undefined")
		return;
	await run("readwrite", async (s) => {
		if (saved !== undefined && checkMeta(await reqP(s.get("meta")))?.saved !== saved)
			return;
		s.clear();
	});
}
