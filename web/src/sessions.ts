// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// A terminal tab's shell session, apart from its terminal (terminals.ts),
// so that tests/terminals-host.ts runs this very code in Node. Adapted from
// unkernel's web/src/wterms.ts (open(), pump(), watch(), openFailure()).
// - Opening waits until user space runs (`ready`), then spawn() retries for
//   up to OPEN_TIMEOUT while kwtty is not listening yet. No file: kwtty runs
//   the user's login shell, and the default user is root on FreeBSD
//   (guest/kwtty/kwtty.c), as on the console. The size goes with spawn(),
//   so the shell starts with it; one that changed meanwhile follows.
// - Typing while it opens is kept (PENDING_MAX characters at most) and sent
//   once the shell runs; past that, all of it is dropped, never just a part.
// - Output is read all the time, shown or not: vsock credit follows the
//   reads, so a session nobody reads would block its programs. The next
//   chunk is read once the terminal took the last (`output` settled).
// - The shell exiting ends the session with no note: its tab goes. A shell
//   killed by a signal, a lost connection or a failure to open ends it with
//   a note, which its tab shows until it is closed. The kernel stopping
//   ends it with no note.
// - close() hangs up (the shell and its programs get SIGHUP) and reports
//   nothing.
// - Sessions are detachable: a snapshot keeps them, and after a resume
//   (main.ts, session.ts) a session given `attach` takes its saved session
//   over by id instead of spawning, and kwtty replays its last 64 KiB of
//   output first.
import { PtyError, type AttachOptions, type Pty, type PtyOptions } from "../../unkernel/js/core/tty.ts";

/**
 * How long spawn() waits for the guest's kwtty once user space runs: rc
 * starts it (rc.d/kwtty) a while before the console's login, after the
 * data disk (formatted on a first boot) and the network.
 */
export const OPEN_TIMEOUT = 60_000;
/** Typing kept while a session opens, in characters (or bytes). */
const PENDING_MAX = 65536;

/** What a session needs of the kernel (KernelHandle has it). */
export interface Spawner {
	spawn(file: string | undefined, args: readonly string[], opts: PtyOptions): Promise<Pty>;
	attach(session: string, opts?: AttachOptions): Promise<Pty>;
}

export interface SessionOptions {
	/** The kernel once user space runs; rejects if it never does. */
	ready: () => Promise<Spawner>;
	/** The kernel is starting or running: false once it stopped. */
	alive: () => boolean;
	/** The terminal's size now (fitted to its box). */
	size: () => { cols: number; rows: number };
	/** The shell's output; the next chunk is read once this settles. */
	output: (data: Uint8Array) => void | Promise<void>;
	/** The session opened or ended (not after close()). */
	changed: () => void;
	/** Take over this saved session (Pty.sessionId) instead of spawning a shell. */
	attach?: string;
}

export type SessionState = "opening" | "open" | "ended";

/** Why spawn() failed, for the terminal; null: nothing to show (closed, or the kernel stopped). */
export function openFailure(e: unknown, alive: boolean): string | null {
	const code = e instanceof PtyError ? e.code : undefined;
	if (code === "ABORTED" || code === "ECONNABORTED" || !alive)
		return null;
	if (code === "ETIMEDOUT")
		return `No terminal server answered in the guest within ${OPEN_TIMEOUT / 1000} s ` +
		    "(kwtty on vsock port 1022). The console still works.\n" +
		    "rc.d/kwtty starts it: an /etc/rc.conf changed on the data disk may have turned kwtty_enable off.";
	if (code === "ENODEV")
		return "This kernel was started without the vsock device, so it has no terminal sessions.";
	if (code === "ENOENT")
		return "The saved session of this terminal is gone from the guest (its shell ended, or it was not attached in time).";
	if (code === "EREMOTE")
		return `The guest refused the session: ${(e as Error).message.replace(/^kwtty: /, "")}`;
	return `The terminal session could not open: ${(e as Error)?.message ?? e}`;
}

/** Settle with p, or reject when the signal aborts. */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new PtyError("ABORTED", "the terminal was closed"));
		if (signal.aborted)
			return onAbort();
		signal.addEventListener("abort", onAbort, { once: true });
		p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

export class ShellSession {
	state: SessionState = "opening";
	/** Why it ended, once "ended": "" when the shell exited (or was closed). */
	note = "";
	#o: SessionOptions;
	#pty: Pty | null = null;
	#abort = new AbortController();
	#pending: Array<string | Uint8Array> = [];
	#pendingSize = 0;

	constructor(opts: SessionOptions) {
		this.#o = opts;
	}

	/** The shell's pid in the guest, while it runs. */
	get pid(): number | undefined {
		return this.#pty?.pid;
	}

	/** Its detachable session's id, while it runs (undefined: a guest without the feature). */
	get sessionId(): string | undefined {
		return this.#pty?.sessionId;
	}

	/** Its pty's number (/dev/pts/N), while it runs. */
	get pts(): number | undefined {
		return this.#pty?.pts;
	}

	/** Open the session; settles once it runs or ended (never rejects). */
	async open(): Promise<void> {
		const signal = this.#abort.signal;
		let s: Pty;
		try {
			const vm = await abortable(this.#o.ready(), signal);
			const { cols, rows } = this.#o.size();
			s = this.#o.attach !== undefined ?
			    await vm.attach(this.#o.attach, { cols, rows, signal }) :
			    await vm.spawn(undefined, [], { cols, rows, timeout: OPEN_TIMEOUT, signal, detachable: true });
		} catch (e) {
			this.#end(openFailure(e, this.#o.alive()) ?? "");
			return;
		}
		if (this.state !== "opening") {
			void s.close().catch(() => {});
			return;
		}
		this.#pty = s;
		this.state = "open";
		const { cols, rows } = this.#o.size();
		if (cols !== s.cols || rows !== s.rows)
			s.resize(cols, rows);
		for (const d of this.#pending)
			s.write(d).catch(() => {});
		this.#pending = [];
		this.#o.changed();
		void this.#pump(s);
		this.#watch(s);
	}

	/** Type into the shell; kept while it opens, dropped once it ended. */
	write(d: string | Uint8Array): void {
		if (this.state === "open")
			this.#pty!.write(d).catch(() => {});
		else if (this.state === "opening") {
			this.#pendingSize += d.length;
			if (this.#pendingSize <= PENDING_MAX)
				this.#pending.push(d);
			else
				this.#pending = [];
		}
	}

	/** The terminal's new size (the shell's foreground job gets SIGWINCH). */
	resize(cols: number, rows: number): void {
		this.#pty?.resize(cols, rows);
	}

	/** Hang up, or stop opening. */
	async close(): Promise<void> {
		const s = this.#pty;
		this.state = "ended";
		this.#pty = null;
		this.#pending = [];
		this.#abort.abort();
		if (s)
			await s.close().catch(() => {});
	}

	#end(note: string): void {
		if (this.state === "ended")
			return;
		this.state = "ended";
		this.note = note;
		this.#pty = null;
		this.#pending = [];
		this.#o.changed();
	}

	async #pump(s: Pty): Promise<void> {
		const reader = s.output.getReader();
		try {
			for (;;) {
				const r = await reader.read();
				if (r.done)
					return;
				// Closed: discard the rest, so that `ended` settles.
				if (this.#pty !== s) {
					void reader.cancel();
					return;
				}
				await this.#o.output(r.value);
			}
		} catch {
			// The session failed: `ended` rejects with why.
		}
	}

	#watch(s: Pty): void {
		s.ended.then((end) => {
			if (this.#pty !== s)
				return;
			if (end.type === "exit" || end.type === "closed" || !this.#o.alive())
				this.#end("");
			else if (end.type === "signal")
				this.#end(`The shell was killed by signal ${end.signal}${end.coreDumped ? " (core dumped)" : ""}.`);
			else
				this.#end("The session was lost: its connection closed without an exit status.");
		}, (e: unknown) => {
			if (this.#pty === s)
				this.#end(`The session failed: ${(e as Error)?.message ?? e}`);
		});
	}
}
