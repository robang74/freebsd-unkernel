// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Publish a file to the Vercel Blob store under a content-hashed name, for
// scripts/deploy-pages.sh (the desktop image, PLAN.md section 3.15).
//   node deploy/blob/publish.ts [--dry-run] [--part-size N] FILE NAME
// NAME is [test/]<word>-<sha16>.<ext>, sha16 the first 16 hex digits of
// FILE's SHA-256 (checked). The file is one object, NAME; with
// --part-size, it is parts of N bytes (the last one shorter), part i the
// object <word>-<sha16>-<N>-<i>.part (Blob's CDN caches no object over
// 512 MB, PLAN.md section 3.15): the whole file's hash, the part size and
// the index name a part's bytes, which a browser caches for good. An object is uploaded only when it is not in the
// store yet (a read of its first byte through the public URL answers
// 404); an object of that name with another size stops the script, since
// the name is the content's and an object is never replaced. Present, it
// is checked with Range reads of a few slices and of its end (`bytes=N-`,
// which gives the size) against its bytes of FILE; uploaded, its whole
// content is read back and its SHA-256 compared. FILE is opened once, so
// the bytes hashed, uploaded and checked are the same even if the path is
// replaced meanwhile.
// Prints "SIZE SHA256" of FILE, then "URL SIZE" for each object, in
// order, on stdout, and nothing else there; the deploy puts these in
// build.json.
// --dry-run uploads nothing: it says whether it would, and checks an
// object already present.
// The store and its token come from deploy/blob/env.ts.

import { put } from "@vercel/blob";
import { createHash, randomInt } from "node:crypto";
import { createReadStream, fstatSync, openSync, readSync } from "node:fs";
import { store } from "./env.ts";

const NAME = /^(test\/)?[a-z]+-([0-9a-f]{16})\.[a-z]+$/;
// Range reads in the check of a present object, and the bytes each.
const SLICES = 4, SLICE = 65536;
const MiB = (n: number) => `${(n / 1048576).toFixed(1)} MiB`;

let token = "";
// Never let the token through an error message.
const clean = (s: string) => token ? s.split(token).join("<token>") : s;
function die(msg: string): never {
	console.error(`blob-publish: ${clean(msg)}`);
	process.exit(1);
}

// A stream of bytes [off, off + len) of the file behind fd, which stays open.
const stream = (fd: number, off: number, len: number) =>
	createReadStream("", { fd, start: off, end: off + len - 1, autoClose: false });

async function sha256(s: AsyncIterable<Uint8Array>): Promise<string> {
	const h = createHash("sha256");
	for await (const b of s)
		h.update(b);
	return h.digest("hex");
}

function readLocal(fd: number, off: number, len: number): Buffer {
	const b = Buffer.alloc(len);
	let n = 0;
	while (n < len) {
		const r = readSync(fd, b, n, len - n, off + n);
		if (r === 0)
			die(`short read of the local file at ${off + n}`);
		n += r;
	}
	return b;
}

// A fetch of url; with `range`, a Range read. A new object can answer 404
// for a few seconds after its upload, some reads at a time (the store's
// edges learn of it one by one): wait for it, up to a minute.
async function get(url: string, range?: string): Promise<Response> {
	for (let i = 0; ; i++) {
		const r = await fetch(url, { headers: range ? { Range: range } : {} });
		if (r.status !== 404 || i === 30)
			return r;
		await r.arrayBuffer();
		await new Promise((resolve) => setTimeout(resolve, 2000));
	}
}

// Range-read bytes off-end of url and compare them with the file's at
// base + off; the end of the object is read as `bytes=off-`.
async function slice(url: string, fd: number, base: number, size: number, off: number, end: number) {
	const r = await get(url, `bytes=${off}-${end === size - 1 && off > 0 ? "" : end}`);
	const body = Buffer.from(await r.arrayBuffer());
	const cr = r.headers.get("content-range");
	if (r.status !== 206 || cr !== `bytes ${off}-${end}/${size}` ||
	    !body.equals(readLocal(fd, base + off, end - off + 1)))
		die(`${url}: bytes ${off}-${end} differ from the local file ` +
		    `(status ${r.status}, ${cr ?? "no Content-Range"}, ${body.length} bytes)`);
}

// Check a present object: a few slices, the first one and the end.
async function check(url: string, fd: number, base: number, size: number) {
	const last = Math.max(0, size - SLICE);
	const offs = new Set<number>([0, last]);
	for (let i = 0; i < SLICES - 2; i++)
		offs.add(randomInt(0, last + 1));
	for (const off of offs)
		await slice(url, fd, base, size, off, Math.min(off + SLICE, size) - 1);
}

const args = process.argv.slice(2);
const dry = args[0] === "--dry-run";
if (dry)
	args.shift();
let partSize = 0;
if (args[0] === "--part-size") {
	partSize = Number(args[1]);
	if (!Number.isSafeInteger(partSize) || partSize <= 0)
		die(`bad part size ${JSON.stringify(args[1])}`);
	args.splice(0, 2);
}
if (args.length !== 2)
	die("usage: node deploy/blob/publish.ts [--dry-run] [--part-size N] FILE NAME");
const [file, name] = args;
const nm = NAME.exec(name);
if (!nm)
	die(`bad object name ${JSON.stringify(name)}`);
let fd: number;
try {
	fd = openSync(file, "r");
} catch (e) {
	die(`${file}: ${(e as Error).message}`);
}
const st = fstatSync(fd);
if (!st.isFile() || st.size === 0)
	die(`${file} is not a file with data`);
const size = st.size;
const sum = await sha256(stream(fd, 0, size));
if (sum.slice(0, 16) !== nm[2])
	die(`${name} does not name ${file} (SHA-256 ${sum})`);

let s;
try {
	s = store();
} catch (e) {
	die((e as Error).message);
}

// The objects: the file, or its parts.
const objs: Array<{ name: string; off: number; size: number }> = [];
if (!partSize)
	objs.push({ name, off: 0, size });
else
	for (let off = 0, i = 0; off < size; off += partSize, i++)
		objs.push({ name: `${name.replace(/\.[a-z]+$/, "")}-${partSize}-${i}.part`, off, size: Math.min(partSize, size - off) });

// Publish bytes [off, off + n) of the file as the object `oname`.
async function publish(oname: string, off: number, n: number): Promise<string> {
	const url = `${s.base}/${oname}`;
	// HEAD answers without a Content-Length: the size is a 1-byte read's
	// Content-Range.
	const probe = await fetch(url, { headers: { Range: "bytes=0-0" } });
	await probe.arrayBuffer();
	const have = /^bytes 0-0\/([0-9]+)$/.exec(probe.headers.get("content-range") ?? "")?.[1];
	let present: boolean;
	if (probe.status === 206 && Number(have) === n)
		present = true;
	else if (probe.status === 206)
		die(`${url} is in the store with ${have ?? "unknown"} bytes, not ${n}: it is not this file`);
	else if (probe.status === 404)
		present = false;
	else
		die(`${url}: status ${probe.status}`);

	if (present) {
		console.error(`blob-publish: ${url} is in the store`);
		await check(url, fd, off, n);
	} else if (dry) {
		console.error(`blob-publish: dry run: would upload ${file} at ${off} (${MiB(n)}) as ${url}`);
	} else {
		if (!token) {
			try {
				token = s.token();
			} catch (e) {
				die((e as Error).message);
			}
		}
		const want = await sha256(stream(fd, off, n));
		console.error(`blob-publish: uploading ${file} at ${off} (${MiB(n)}) as ${url}`);
		let r: { url: string } | null = null;
		try {
			r = await put(oname, stream(fd, off, n), {
				access: "public", addRandomSuffix: false, allowOverwrite: false,
				contentType: "application/octet-stream",
				// The name is the content's: it can be cached for good.
				cacheControlMaxAge: 365 * 24 * 3600,
				multipart: true, token,
			});
		} catch (e) {
			// The probe can reach an edge that has not learned of a new
			// object yet (see get()): then the object is there, perhaps from
			// an upload whose check failed, and is read back whole below.
			if (!/already exists/.test((e as Error).message))
				die(`upload of ${oname}: ${(e as Error).message}`);
			console.error(`blob-publish: ${url} is in the store (the probe missed it)`);
		}
		if (r && r.url !== url)
			die(`the store put ${oname} at ${r.url}, not ${url}`);
		// All of it back: a part stored wrong would not show in a few slices.
		await slice(url, fd, off, n, n - 1, n - 1);
		const g = await get(url);
		if (g.status !== 200 || !g.body)
			die(`GET ${url}: status ${g.status}`);
		const back = await sha256(g.body);
		if (back !== want)
			die(`${url} reads back with SHA-256 ${back}, not ${want}`);
	}
	if (!dry || present)
		console.error(`blob-publish: ${url} matches ${file} at ${off} (${MiB(n)})`);
	return url;
}

const out = [`${size} ${sum}`];
for (const o of objs)
	out.push(`${await publish(o.name, o.off, o.size)} ${o.size}`);
console.log(out.join("\n"));
