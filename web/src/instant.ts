// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Instant boot: the deploy boots the default machine under Node, saves it
// at its shell prompt and ships the snapshot with its data disk as a
// template (scripts/mkinstant.ts, scripts/deploy-pages.sh). build.json
// names both with their SHA-256; a page that may use them (main.ts: the
// default settings, its own data disk not made yet, no saved session)
// fetches them here, checks the hashes and decodes the snapshot. A
// snapshot is kernel memory, so nothing that fails the check is restored.

import { decodeSnapshot, type KernelSnapshot } from "../../unkernel/js/core/snapshot.ts";

export interface InstantFile { file: string; sha256: string; bytes: number }
/** instant.json (scripts/mkinstant.ts): what the snapshot was made with. */
export interface InstantManifest {
	kernel: string;
	root: string;
	memoryMiB: number;
	net: boolean;
	/** GPU acceleration (kwgpu with the 3D side): a manifest without it had none. */
	gpu: boolean;
	dataDiskSize: number;
	snapshot: InstantFile;
	template: InstantFile;
	/** The console's screen at the snapshot. */
	screen: string;
}
/** build.json: the deploy's sources, file names and instant boot. */
export interface BuildInfo {
	kernel?: string;
	kernelRepo?: string;
	unkernel?: string;
	unkernelRepo?: string;
	wland?: string;
	wlandRepo?: string;
	site?: string;
	/** The kernel's and the root's files, and the renderer's directory. */
	files?: { kernel: string; root: string; gl?: string };
	/** The unkernel commit the renderer was built from (scripts/mkvirgl.sh). */
	gl?: string;
	instant?: InstantManifest;
	/** The root images (distro.ts): { name, url, size, sha256, image }. */
	distros?: unknown;
}

const HEX64 = /^[0-9a-f]{64}$/;
// A plain file name in the site's directory.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const isFile = (f: unknown): f is InstantFile => {
	const o = f as InstantFile;
	return typeof o === "object" && o !== null && typeof o.file === "string" && NAME.test(o.file) &&
	    typeof o.sha256 === "string" && HEX64.test(o.sha256) && Number.isSafeInteger(o.bytes) && o.bytes > 0;
};

/** `n` if it is a file name in the site's directory (no path, no scheme), else undefined. */
export function plainName(n: unknown): string | undefined {
	return typeof n === "string" && NAME.test(n) ? n : undefined;
}

/** build.json's instant entry if it is well formed (gpu false where it is not given), else null. */
export function instantManifest(b: BuildInfo | null): InstantManifest | null {
	const m = b?.instant;
	if (!m || typeof m !== "object")
		return null;
	return Number.isInteger(m.memoryMiB) && typeof m.net === "boolean" &&
	    (m.gpu === undefined || typeof m.gpu === "boolean") &&
	    Number.isSafeInteger(m.dataDiskSize) && typeof m.screen === "string" &&
	    isFile(m.snapshot) && isFile(m.template) ? { ...m, gpu: m.gpu === true } : null;
}

/** This load's machine, as the shipped snapshot must match it. */
export interface InstantHere { distro: string; memoryMiB: number; net: boolean; gpu: boolean; dataDiskSize: number }

/**
 * The shipped snapshot restores onto this load's machine: the same memory,
 * devices and data disk size, and the image it was made on, which is
 * Minimal (the deploy makes it on the default machine). Desktop boots cold.
 */
export function instantFits(m: InstantManifest, here: InstantHere): boolean {
	return here.distro === "minimal" && m.memoryMiB === here.memoryMiB && m.net === here.net && m.gpu === here.gpu &&
	    m.dataDiskSize === here.dataDiskSize;
}

async function fetchChecked(f: InstantFile, base: string): Promise<Uint8Array<ArrayBuffer>> {
	const r = await fetch(new URL(f.file, base));
	if (!r.ok)
		throw new Error(`${f.file}: HTTP ${r.status}`);
	const b = new Uint8Array(await r.arrayBuffer());
	if (b.byteLength !== f.bytes)
		throw new Error(`${f.file}: ${b.byteLength} bytes, not ${f.bytes}`);
	const h = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
	const hex = Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("");
	if (hex !== f.sha256)
		throw new Error(`${f.file}: its SHA-256 is not the one in build.json`);
	return b;
}

/**
 * The shipped snapshot, decoded, and the data disk's template (gzipped
 * kwsparse, as the data disk spec takes it), both checked against `m`.
 * Rejects with the reason on any failure.
 */
export async function loadInstant(m: InstantManifest, base: string): Promise<{ snap: KernelSnapshot; template: Uint8Array }> {
	const [gz, template] = await Promise.all([fetchChecked(m.snapshot, base), fetchChecked(m.template, base)]);
	const raw = await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
	return { snap: decodeSnapshot(new Uint8Array(raw)), template };
}
