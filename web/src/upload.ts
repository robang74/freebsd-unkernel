// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Files of the host put into the guest (transfers.ts), from unkernel's
// web/src/upload.ts: each is streamed to a program's stdin (vm.spawn() on
// pipes, kwtty's PIPES), so a large one is never whole in page memory, and
// lands in ~/Downloads of the guest's default user (kwtty's: root on
// FreeBSD, the user the terminals run as), made if missing, under its own
// name, or "name (2).ext" where that is taken: an upload never replaces a
// file. It is written to a hidden temporary file there first, checked for
// its size and linked to its name with link(1) (link(2): it neither follows
// a symbolic link nor goes into a directory of that name; a file system
// without hard links fails the upload), so a reader never sees a partial
// file; a failed or cancelled upload removes its temporary file (on EXIT or
// SIGHUP, which Cancel sends). One cut short by the machine stopping (the
// tab closed, a reboot) is left, and cleanStale() removes those before a
// kernel's first upload: no upload outlives its kernel (pipe sessions are
// not detachable). What differs from unkernel's: FreeBSD's stat(1) and
// link(1), a check of the free space before the bytes are sent, cancelling,
// the stale files, and no other directory (no /proc to find a terminal's
// shell).
// Only types are imported, so Node can run this module as it is.
import type { KernelHandle } from "../../unkernel/js/core/instance.ts";

/** The longest name kept, UTF-8 bytes (UFS's limit is 255; " (999)" and the rest still fit). */
const NAME_MAX = 200;

/** The most bytes of the script's stdout or stderr read (a path, a line). */
const OUT_MAX = 16384;

// Writes stdin ($2 bytes) as $1 into ~/Downloads (made), prints the path it
// got. (\$ and \\ are JavaScript's escapes; $1 and the like are the shell's.)
// df's Avail leaves out UFS's reserve, which root may use: the check only
// spares sending what cannot fit; ENOSPC from cat decides the rest.
const UPLOAD_SH = `set -e
t=
trap 'rm -f "$t"' EXIT
trap 'exit 1' HUP INT TERM PIPE
cd
mkdir -p Downloads
cd Downloads
avail=$(df -Pk . | awk 'NR == 2 { print $4 }') || avail=
case $avail in *[!0-9]*) avail= ;; esac
if [ -n "$avail" ] && [ "$2" -gt $((avail * 1024)) ]; then
	echo "not enough space in ~/Downloads ($avail KiB free)" >&2
	exit 1
fi
t=$(mktemp ./.upload.XXXXXX)
cat > "$t"
size=$(stat -f %z "$t")
if [ "$size" != "$2" ]; then echo "got $size of $2 bytes" >&2; exit 1; fi
chmod 644 "$t"
case "$1" in
	?*.*) s=\${1%.*} e=.\${1##*.} ;;
	*) s=$1 e= ;;
esac
f=$1 n=1
until link "$t" "./$f" 2>/dev/null; do
	if [ ! -e "./$f" ] && [ ! -L "./$f" ]; then echo "cannot link $f (no hard links here?)" >&2; exit 1; fi
	if [ "$n" -ge 999 ]; then echo "$f (2) to ($n) exist" >&2; exit 1; fi
	n=$((n + 1))
	f="$s ($n)$e"
done
pwd=$(pwd)
printf '%s' "\${pwd%/}/$f"`;

/** A file's name as one plain path component, either way (download.ts has the guest's for the host). */
export function safeName(name: string): string {
	// No separators or control characters (a newline would split a
	// uri-list or a pasted line), and no bidirectional controls (a shown
	// name reads as it is: no "photo<RLO>gnp.exe" shown as "photoexe.png").
	let s = name.replace(/[/\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "_").trim();
	if (s === "" || s === "." || s === "..")
		s = "file";
	const enc = new TextEncoder();
	if (enc.encode(s).length <= NAME_MAX)
		return s;
	// The stem cut in one pass (a guest's name may be 64 KiB): encodeInto
	// stops before a character that does not fit, so none is split.
	const dot = s.lastIndexOf("."), ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : "";
	const stem = ext ? s.slice(0, dot) : s;
	const { read } = enc.encodeInto(stem, new Uint8Array(NAME_MAX - enc.encode(ext).length));
	return stem.slice(0, read) + ext;
}

/** A host file's name as one path component of the guest. */
export function guestName(name: string): string {
	const s = safeName(name);
	// Not a temporary file's name: cleanStale() removes those.
	return /^\.upload\..{6}$/.test(s) ? `_${s}` : s;
}

/** Remove the temporary files of uploads cut short (see the top): before a kernel's first upload. */
export async function cleanStale(vm: KernelHandle): Promise<void> {
	await vm.exec("/bin/sh", ["-c", "rm -f ~/Downloads/.upload.??????"], { timeout: 10_000 }).catch(() => {});
}

/** At most `max` bytes of `s` as text; the rest is read and dropped. */
async function readCapped(s: ReadableStream<Uint8Array>, max: number): Promise<string> {
	const parts: Uint8Array[] = [];
	let n = 0;
	const r = s.getReader();
	for (let c = await r.read(); !c.done; c = await r.read()) {
		if (n < max)
			parts.push(c.value.subarray(0, max - n));
		n += c.value.length;
	}
	return new TextDecoder().decode(await new Blob(parts).arrayBuffer());
}

/** Put one file into ~/Downloads (see the top); resolves its absolute path. `onBytes`: bytes sent so far; `signal` cancels. */
export async function uploadFile(vm: KernelHandle, file: File,
    opts: { onBytes?: (sent: number) => void; signal?: AbortSignal } = {}): Promise<string> {
	const name = guestName(file.name);
	opts.signal?.throwIfAborted();
	const p = await vm.spawn("/bin/sh", ["-c", UPLOAD_SH, "sh", name, String(file.size)], { pty: false });
	// Hung up, the script removes its temporary file and fails.
	const hangUp = () => { p.close().catch(() => {}); };
	opts.signal?.addEventListener("abort", hangUp, { once: true });
	if (opts.signal?.aborted)
		hangUp();
	let sent = 0;
	const count = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, c) { sent += chunk.length; c.enqueue(chunk); opts.onBytes?.(sent); },
	});
	// A file that cannot be read (a folder) must not end in EOF (the script
	// would take what came): no abort of stdin, a hang-up instead.
	const feeding = file.stream().pipeThrough(count).pipeTo(p.stdin, { preventAbort: true }).then(() => null, (e: unknown) => {
		hangUp();
		return e as Error;
	});
	try {
		const [out, err, fed] = await Promise.all([readCapped(p.stdout, OUT_MAX), readCapped(p.stderr, OUT_MAX), feeding]);
		const end = await p.ended.catch(() => null);
		// Linked before a late Cancel: it is there.
		if (end?.type === "exit" && end.code === 0 && out && !fed)
			return out;
		if (opts.signal?.aborted)
			throw new Error(`${file.name}: cancelled`);
		const why = err.trim().split("\n")[0] ||
		    (fed?.name === "NotFoundError" || fed?.name === "NotReadableError" ? "it cannot be read (folders are not copied)" : fed?.message) ||
		    "the guest's program ended";
		throw new Error(`${file.name}: ${why}`);
	} finally {
		opts.signal?.removeEventListener("abort", hangUp);
	}
}
