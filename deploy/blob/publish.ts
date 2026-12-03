// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Publish a file to the Vercel Blob store under a content-hashed name, for
// scripts/deploy-pages.sh (the desktop image, PLAN.md section 3.15).
//   node deploy/blob/publish.ts [--dry-run] FILE NAME
// NAME is [test/]<word>-<sha16>.<ext>, sha16 the first 16 hex digits of
// FILE's SHA-256 (checked). The object is uploaded only when it is not in
// the store yet (a read of its first byte through the public URL answers
// 404); an object of that name with another size stops the script, since
// the name is the content's and an object is never replaced. Present, it
// is checked with Range reads of a few slices and of its end (`bytes=N-`,
// which gives the size) against FILE; uploaded, its whole content is read
// back and its SHA-256 compared. FILE is opened once, so the bytes hashed,
// uploaded and checked are the same even if the path is replaced meanwhile.
// Prints "URL SIZE SHA256" on stdout, and nothing else there; the deploy
// puts these in build.json.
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

// A stream of the whole file behind fd, which stays open.
const whole = (fd: number) => createReadStream("", { fd, start: 0, autoClose: false });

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

// Range-read bytes off-end of url and compare them with the file's; the
// end of the file is read as `bytes=off-`, which the page also sends.
async function slice(url: string, fd: number, size: number, off: number, end: number) {
	const r = await get(url, `bytes=${off}-${end === size - 1 && off > 0 ? "" : end}`);
	const body = Buffer.from(await r.arrayBuffer());
	const cr = r.headers.get("content-range");
	if (r.status !== 206 || cr !== `bytes ${off}-${end}/${size}` ||
	    !body.equals(readLocal(fd, off, end - off + 1)))
		die(`${url}: bytes ${off}-${end} differ from the local file ` +
		    `(status ${r.status}, ${cr ?? "no Content-Range"}, ${body.length} bytes)`);
}

// Check a present object: a few slices, the first one and the end.
async function check(url: string, fd: number, size: number) {
	const last = Math.max(0, size - SLICE);
	const offs = new Set<number>([0, last]);
	for (let i = 0; i < SLICES - 2; i++)
		offs.add(randomInt(0, last + 1));
	for (const off of offs)
		await slice(url, fd, size, off, Math.min(off + SLICE, size) - 1);
}

const args = process.argv.slice(2);
const dry = args[0] === "--dry-run";
if (dry)
	args.shift();
if (args.length !== 2)
	die("usage: node deploy/blob/publish.ts [--dry-run] FILE NAME");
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
const sum = await sha256(whole(fd));
if (sum.slice(0, 16) !== nm[2])
	die(`${name} does not name ${file} (SHA-256 ${sum})`);

let s;
try {
	s = store();
} catch (e) {
	die((e as Error).message);
}
const url = `${s.base}/${name}`;

// HEAD answers without a Content-Length: the size is a 1-byte read's
// Content-Range.
const probe = await fetch(url, { headers: { Range: "bytes=0-0" } });
await probe.arrayBuffer();
const have = /^bytes 0-0\/([0-9]+)$/.exec(probe.headers.get("content-range") ?? "")?.[1];
let present: boolean;
if (probe.status === 206 && Number(have) === size)
	present = true;
else if (probe.status === 206)
	die(`${url} is in the store with ${have ?? "unknown"} bytes, not ${size}: it is not this file`);
else if (probe.status === 404)
	present = false;
else
	die(`${url}: status ${probe.status}`);

if (present) {
	console.error(`blob-publish: ${url} is in the store`);
	await check(url, fd, size);
} else if (dry) {
	console.error(`blob-publish: dry run: would upload ${file} (${MiB(size)}) as ${url}`);
} else {
	try {
		token = s.token();
	} catch (e) {
		die((e as Error).message);
	}
	console.error(`blob-publish: uploading ${file} (${MiB(size)}) as ${url}`);
	let r;
	try {
		r = await put(name, whole(fd), {
			access: "public", addRandomSuffix: false, allowOverwrite: false,
			contentType: "application/octet-stream",
			// The name is the content's: it can be cached for good.
			cacheControlMaxAge: 365 * 24 * 3600,
			multipart: true, token,
		});
	} catch (e) {
		die(`upload of ${name}: ${(e as Error).message}`);
	}
	if (r.url !== url)
		die(`the store put ${name} at ${r.url}, not ${url}`);
	// All of it back: a part stored wrong would not show in a few slices.
	await slice(url, fd, size, size - 1, size - 1);
	const g = await get(url);
	if (g.status !== 200 || !g.body)
		die(`GET ${url}: status ${g.status}`);
	const back = await sha256(g.body);
	if (back !== sum)
		die(`${url} reads back with SHA-256 ${back}, not ${sum}`);
}
if (!dry || present)
	console.error(`blob-publish: ${url} matches ${file} (${MiB(size)})`);
console.log(`${url} ${size} ${sum}`);
