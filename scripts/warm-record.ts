// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Record an image's warm set (scripts/mkwarm.sh): loaded into unkernel's
// Node CLI with NODE_OPTIONS=--import, it notes every read of the disk
// file WARM_IMAGE until the file WARM_STOP exists (checked at most every
// 100 ms), and when the process exits writes WARM_OUT: the image's SHA-256
// (WARM_SUM) on the first line, then the chunks read as "OFFSET LENGTH"
// byte ranges, one per line, in the order the boot first read them, as
// many as fit in WARM_MAX bytes (default 64 MiB, what the page takes:
// web/src/distro.ts MAX_PREFETCH_BYTES); the rest are dropped, and said
// so on stderr. A chunk is HttpBase's 256 KiB; runs of chunks with at most
// WARM_GAP unread chunks between them (default 1) are one range, so the
// page fetches them in one request. Nothing read: no file.

import { existsSync, writeFileSync } from "node:fs";
import { FileDisk } from "../unkernel/js/node/disk.ts";

const CHUNK = 256 * 1024;
const image = process.env.WARM_IMAGE, out = process.env.WARM_OUT, sum = process.env.WARM_SUM, stop = process.env.WARM_STOP;
const gap = Number(process.env.WARM_GAP ?? 1), max = Number(process.env.WARM_MAX ?? 64 * 1024 * 1024);
if (!image || !out || !sum || !stop)
	throw new Error("warm-record: WARM_IMAGE, WARM_OUT, WARM_SUM and WARM_STOP must be set");
if (!Number.isSafeInteger(gap) || gap < 0 || !Number.isSafeInteger(max) || max < CHUNK)
	throw new Error("warm-record: bad WARM_GAP or WARM_MAX");

/** Chunk index -> the order it was first read in. */
const first = new Map<number, number>();
let size = 0, recording = true, checked = 0;
const read = FileDisk.prototype.read;
FileDisk.prototype.read = function (this: FileDisk, off: number, views: Uint8Array[]): void {
	if (recording && Date.now() - checked >= 100) {
		checked = Date.now();
		recording = !existsSync(stop);
	}
	if (recording && this.path === image) {
		const len = views.reduce((n, v) => n + v.length, 0);
		size = this.size;
		for (let c = Math.floor(off / CHUNK); len > 0 && c <= Math.floor((off + len - 1) / CHUNK); c++)
			if (!first.has(c))
				first.set(c, first.size);
	}
	read.call(this, off, views);
};

process.on("exit", () => {
	// Ranges of chunks no more than `gap` apart, in the order of the first
	// read in each.
	const cs = [...first.keys()].sort((a, b) => a - b);
	const runs: Array<{ c0: number; c1: number; at: number }> = [];
	for (const c of cs) {
		const r = runs.at(-1);
		if (r && c - r.c1 <= gap) {
			r.c1 = c + 1;
			r.at = Math.min(r.at, first.get(c)!);
		} else
			runs.push({ c0: c, c1: c + 1, at: first.get(c)! });
	}
	runs.sort((a, b) => a.at - b.at);
	const lines: string[] = [];
	let bytes = 0;
	for (const r of runs) {
		const len = Math.min(size, r.c1 * CHUNK) - r.c0 * CHUNK;
		if (bytes + (r.c1 - r.c0) * CHUNK > max) {
			console.error(`warm-record: ${runs.length - lines.length} ranges over ${max} bytes dropped`);
			break;
		}
		bytes += (r.c1 - r.c0) * CHUNK;
		lines.push(`${r.c0 * CHUNK} ${len}`);
	}
	if (lines.length)
		writeFileSync(out, `${sum}\n${lines.join("\n")}\n`);
});
