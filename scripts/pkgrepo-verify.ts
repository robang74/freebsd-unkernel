// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Check our package repository (scripts/mkpkgrepo.sh) before it is
// published (scripts/deploy-pages.sh): DIR holds exactly meta, meta.conf,
// the two catalog archives pkg reads (data.pkg, packagesite.pkg) and the
// packages they list; each archive's signature verifies with PUBKEY, the
// image's key (pkg's "pubkey" scheme: RSA with SHA-256 over the SHA-256, in
// hex, of the archive's catalog file); both catalogs list libdrm and
// xwayland-satellite alone, annotated kwgpu-libdrm (scripts/mklibdrm.sh)
// and kw-xwayland-satellite (scripts/mksatellite.sh), each at a path
// under All/Hashed/ that is the package file, of the listed size. A
// package's checksum is pkg's own encoding: mkpkgrepo.sh has the build
// host's pkg fetch it, and a guest's pkg checks it.
//   node scripts/pkgrepo-verify.ts DIR PUBKEY   -> exit 1 naming the failure
import { createHash, createPublicKey, verify } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

const die = (m: string): never => {
	console.error(`pkgrepo-verify: ${m}`);
	process.exit(1);
};
const [dir, pubFile] = process.argv.slice(2);
if (!dir || !pubFile)
	die("usage: node scripts/pkgrepo-verify.ts DIR PUBKEY");
const pub = createPublicKey(readFileSync(pubFile));

// The regular files of a tar archive (pkg writes ustar and pax).
function untar(b: Buffer): Map<string, Buffer> {
	const files = new Map<string, Buffer>();
	const field = (h: Buffer, at: number, n: number) => h.subarray(at, at + n).toString("latin1").replace(/\0.*$/s, "");
	for (let o = 0; o + 512 <= b.length;) {
		const h = b.subarray(o, o + 512);
		if (h.every((x) => x === 0))
			break;
		const size = parseInt(field(h, 124, 12).trim() || "0", 8);
		const type = field(h, 156, 1);
		o += 512;
		if (!Number.isSafeInteger(size) || o + size > b.length)
			die("a catalog archive is truncated");
		if (type === "0" || type === "")
			files.set(field(h, 0, 100), b.subarray(o, o + size));
		o += Math.ceil(size / 512) * 512;
	}
	return files;
}

// A catalog archive's file, after its signature is checked.
function catalog(archive: string, name: string): string {
	let files: Map<string, Buffer>;
	try {
		files = untar(zstdDecompressSync(readFileSync(join(dir, archive))));
	} catch (e) {
		return die(`${archive}: ${(e as Error).message}`);
	}
	const body = files.get(name);
	const sig = files.get("signature");
	if (!body || !sig || files.size !== 2)
		die(`${archive} is not ${name} and its signature`);
	// pkg stores the signature with a NUL after it.
	const n = (pub.asymmetricKeyDetails?.modulusLength ?? 0) / 8;
	if (sig!.length !== n + 1 || sig![n] !== 0)
		die(`${archive}: the signature is not one for ${pubFile}'s key`);
	const hex = createHash("sha256").update(body!).digest("hex");
	if (!verify("sha256", Buffer.from(hex), pub, sig!.subarray(0, n)))
		die(`${archive}: the signature does not verify with ${pubFile}`);
	return body!.toString("utf8");
}

type Pkg = { name?: unknown; repopath?: unknown; pkgsize?: unknown; annotations?: Record<string, unknown> };
// The packages the catalogs list, and each one's annotation.
const ours = new Map([["libdrm", "kwgpu-libdrm"], ["xwayland-satellite", "kw-xwayland-satellite"]]);
function each(list: Pkg[], what: string): Map<string, Pkg> {
	const names = list.map((p) => String(p.name));
	if (names.length !== ours.size || names.some((n) => !ours.has(n)) || new Set(names).size !== names.length)
		die(`${what} lists ${names.join(", ") || "nothing"}, not ${[...ours.keys()].join(" and ")}`);
	for (const p of list)
		if (p.annotations?.[ours.get(String(p.name))!] === undefined)
			die(`${what}: ${String(p.name)} is not ours (no ${ours.get(String(p.name))} annotation)`);
	return new Map(list.map((p) => [String(p.name), p]));
}

const conf = readFileSync(join(dir, "meta.conf"), "utf8");
if (!/^data = "data";$/m.test(conf) || !/^manifests_archive = "packagesite";$/m.test(conf) ||
    !/^packing_format = "tzst";$/m.test(conf))
	die("meta.conf names other catalog files than data.pkg and packagesite.pkg");
const data = each((JSON.parse(catalog("data.pkg", "data")) as { packages: Pkg[] }).packages ?? [], "data.pkg");
const site = each(catalog("packagesite.pkg", "packagesite.yaml").split("\n").filter((l) => l)
    .map((l) => JSON.parse(l) as Pkg), "packagesite.pkg");
const paths: string[] = [];
for (const [name, d] of data) {
	const path = d.repopath;
	if (typeof path !== "string" || !path.startsWith(`All/Hashed/${name}-`) ||
	    !/^All\/Hashed\/[^/]+\.pkg$/.test(path) || site.get(name)!.repopath !== path)
		die(`the catalogs' ${name} path is not one file in All/Hashed: ${String(path)}`);
	const st = statSync(join(dir, path), { throwIfNoEntry: false });
	if (!st?.isFile() || st.size !== d.pkgsize)
		die(`${path} is not a file of ${String(d.pkgsize)} bytes`);
	paths.push(path);
}

// Nothing else is published.
const want = new Set(["meta", "meta.conf", "data.pkg", "packagesite.pkg", ...paths]);
const have = (readdirSync(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => !e.isDirectory())
    .map((e) => join(e.parentPath, e.name).slice(dir.replace(/\/$/, "").length + 1));
for (const f of have)
	if (!want.has(f))
		die(`${f} is not part of the repository`);
if (have.length !== want.size)
	die(`missing: ${[...want].filter((f) => !have.includes(f)).join(", ")}`);
console.log(`pkgrepo-verify: ${paths.join(", ")}, signed with ${pubFile}: ok`);
