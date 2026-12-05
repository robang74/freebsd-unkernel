// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The root images (PLAN.md 3.15): Minimal, the default, and Desktop, with
// the Wayland and X stack and Mesa installed. A deploy lists them in
// build.json's `distros` (scripts/deploy-pages.sh): Minimal beside the
// page, Desktop on Vercel Blob (over GitHub Pages' file limit), each named
// by its content hash and with its size, which the page passes to the disk
// since Blob does not let the page read Content-Range (HttpBaseOptions.size).
// Desktop is in `parts` (each a URL and a size, named by the whole image's
// hash and the part's index): Blob's CDN caches no object over 512 MB, and
// an uncached range takes 200-300 ms where a cached one takes about 100
// (PLAN.md 3.15). The disk reads the parts as one image
// (HttpBaseOptions.parts): their sizes must sum to the image's, and each
// but the last be a multiple of the disk's chunk (PART_ALIGN).
// Desktop's entry may have `prefetch`, its warm set (scripts/mkwarm.sh):
// the [offset, length] byte ranges a boot to foot reads, in the order it
// first reads them, which the disk fetches up front in a few large
// requests (HttpBaseOptions.prefetch) instead of one round trip per chunk
// the guest asks for (PLAN.md 3.15). The page holds the list to the image
// (each range inside it) and to MAX_PREFETCH_BYTES counted in whole chunks,
// range by range (so to 256 ranges), so a list cannot make the page fetch
// more than that; a list that fails is dropped, and the image is read
// lazily.
// A site without the list (an older deploy, a development server) has
// Minimal only, under build.json's `files.root` or minimal.uzip.
//
// Trust: build.json is the site's own, as trusted as this script. An
// image is read lazily, block by block, and nothing checks the blocks
// against the SHA-256 in build.json (that needs a per-chunk hash list,
// TODO.md): its URL names its hash, the deploy never overwrites or deletes
// a name (deploy/blob/publish.ts), and Blob's TLS endpoint, with whoever
// holds the store's token, is trusted to serve that content. The image is
// the root file system: it runs as root with the network and the whole
// data disk, so the store guards the user's saved files too. An entry
// whose URL, or any of whose parts' URLs, is anything but a file beside the
// page or a file at the top of this deploy's store is ignored. The store is the origin of BLOB_BASE_URL
// (scripts/local.env), fixed in the page at build time (FBSD_IMAGE_STORE,
// web/vite.config.ts), so a build.json that names another store, Vercel's
// or anyone's, boots Minimal; a build without one takes images beside the
// page only. The development server's test pins its second local origin
// the same way (scripts/test-desktop-browser.sh).
// Nothing here touches the DOM (tests/session-logic.ts runs it in Node).

import { plainName, type BuildInfo } from "./instant.ts";

export const DISTROS = ["minimal", "desktop"] as const;
export type DistroName = (typeof DISTROS)[number];
export const DISTRO_DEFAULT: DistroName = "minimal";

/** A root image this site has: its URL (its first part's) and, from build.json, its size, parts and warm set. */
export interface DistroImage { url: URL; size?: number; parts?: Array<{ url: URL; size: number }>; prefetch?: Array<[number, number]> }

/** At most this many parts: 64 MiB parts of a 16 GiB image. */
const MAX_PARTS = 256;
/** HttpBase's default chunk, which every part but the last must be a multiple of. */
const PART_ALIGN = 256 * 1024;

/** A warm set's bound: bytes in whole chunks (the disk fetches whole chunks), range by range. */
export const MAX_PREFETCH_BYTES = 64 * 1024 * 1024;

const FILE_PATH = /^\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const isDistro = (n: unknown): n is DistroName => DISTROS.includes(n as DistroName);
export const distroLabel = (n: string): string => n.charAt(0).toUpperCase() + n.slice(1);

/**
 * `u` as an image URL this page accepts (see the trust note above), else
 * null: a file beside `page`, or one at the top of `store` (an origin; ""
 * for none).
 */
export function imageUrl(u: unknown, page: URL, store: string): URL | null {
	if (typeof u !== "string" || /[?#]/.test(u))
		return null;
	const name = plainName(u);
	if (name)
		return new URL(name, page);
	let url: URL;
	try {
		url = new URL(u);
	} catch {
		return null;
	}
	if (url.username || url.password || url.search || url.hash || !FILE_PATH.test(url.pathname))
		return null;
	return store !== "" && url.origin === store ? url : null;
}

/** The root images this site offers, by name; Minimal always. `store` as for imageUrl(). */
export function distroImages(b: BuildInfo | null, page: URL, store: string): Map<DistroName, DistroImage> {
	const out = new Map<DistroName, DistroImage>();
	const list = Array.isArray(b?.distros) ? (b.distros as unknown[]) : [];
	for (const e of list) {
		const o = e as Record<string, unknown> | null;
		if (!o || typeof o !== "object" || !isDistro(o.name) || out.has(o.name) ||
		    !Number.isSafeInteger(o.size) || (o.size as number) <= 0)
			continue;
		if (o.parts === undefined) {
			const url = imageUrl(o.url, page, store);
			if (url)
				out.set(o.name, { url, size: o.size as number, ...warm(o.prefetch, o.size as number) });
			continue;
		}
		const parts = imageParts(o.parts, o.size as number, page, store);
		if (parts)
			out.set(o.name, { url: parts[0].url, size: o.size as number, parts, ...warm(o.prefetch, o.size as number) });
	}
	if (!out.has("minimal"))
		out.set("minimal", { url: new URL(plainName(b?.files?.root) ?? "minimal.uzip", page) });
	return out;
}

/**
 * An entry's `prefetch` as { prefetch } if it is a warm set of an image of
 * `size`: a list of [offset, length] ranges, each inside the image,
 * together no more than MAX_PREFETCH_BYTES in whole chunks (PART_ALIGN,
 * the disk's), each range's counted (so at most 256 ranges). Else (none,
 * or a bad one) {}. The disk's open() refuses a list it would not take
 * (unkernel's checkPrefetch(), a failed boot): this must refuse at least
 * that.
 */
function warm(list: unknown, size: number): { prefetch?: Array<[number, number]> } {
	if (!Array.isArray(list) || list.length === 0)
		return {};
	const out: Array<[number, number]> = [];
	let bytes = 0;
	for (const r of list as unknown[]) {
		if (!Array.isArray(r) || r.length !== 2)
			return {};
		const [off, len] = r as unknown[];
		if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || (off as number) < 0 || (len as number) <= 0 ||
		    (len as number) > size - (off as number))
			return {};
		const o = off as number, l = len as number;
		bytes += (Math.ceil((o + l) / PART_ALIGN) - Math.floor(o / PART_ALIGN)) * PART_ALIGN;
		if (bytes > MAX_PREFETCH_BYTES)
			return {};
		out.push([o, l]);
	}
	return { prefetch: out };
}

/** An entry's `parts` (see imageUrl() for each URL), if they describe an image of `size`; else null. */
function imageParts(list: unknown, size: number, page: URL, store: string): Array<{ url: URL; size: number }> | null {
	if (!Array.isArray(list) || list.length === 0 || list.length > MAX_PARTS)
		return null;
	const out: Array<{ url: URL; size: number }> = [];
	let sum = 0;
	for (const [i, p] of (list as unknown[]).entries()) {
		const o = p as Record<string, unknown> | null;
		const url = o && typeof o === "object" ? imageUrl(o.url, page, store) : null;
		if (!url || !Number.isSafeInteger(o!.size) || (o!.size as number) <= 0 ||
		    (i < list.length - 1 && (o!.size as number) % PART_ALIGN !== 0))
			return null;
		sum += o!.size as number;
		out.push({ url, size: o!.size as number });
	}
	return sum === size ? out : null;
}

/**
 * The image this load boots: ?distro= (`param`) for this load, else the
 * setting. A setting the visitor never chose (null) follows the saved
 * session (`saved`, its record's distro), as GPU acceleration does
 * (session.ts gpuOn()), so a session paused on Desktop resumes there; with
 * none it is DISTRO_DEFAULT. One the site does not have boots Minimal,
 * with `warn` saying so.
 */
export function chooseDistro(param: string | null, setting: DistroName | null, have: ReadonlyMap<DistroName, DistroImage>,
    saved?: string): { name: DistroName; warn: string | null } {
	if (param !== null) {
		if (isDistro(param) && have.has(param))
			return { name: param, warn: null };
		// The name is echoed only when plain: the note goes to the console.
		return { name: DISTRO_DEFAULT, warn: isDistro(param) ? `${distroLabel(param)} is not on this site: booting Minimal` :
		    /^[a-z0-9-]{1,32}$/.test(param) ? `unknown distro "${param}": booting Minimal` : "unknown distro: booting Minimal" };
	}
	const want = setting ?? (isDistro(saved) ? saved : DISTRO_DEFAULT);
	if (have.has(want))
		return { name: want, warn: null };
	return { name: DISTRO_DEFAULT, warn: `${distroLabel(want)} is not on this site: booting Minimal` };
}

/**
 * A root image as a saved session records it (session.ts): an image beside
 * the page by its file name, one in the store by its URL. A later load
 * reads it back with savedRoot(), which pins it as build.json's entries are.
 */
export interface RootRecord { url: string; size: number; parts?: Array<{ url: string; size: number }> }

const recordUrl = (u: URL, page: URL): string => {
	const name = u.pathname.slice(u.pathname.lastIndexOf("/") + 1);
	return plainName(name) && new URL(name, page).href === u.href ? name : u.href;
};

/** `img` as a saved session records it; undefined for an image of unknown size (an older deploy's Minimal). */
export function rootRecord(img: DistroImage, page: URL): RootRecord | undefined {
	if (!img.size)
		return undefined;
	return { url: recordUrl(img.url, page), size: img.size,
	    ...(img.parts ? { parts: img.parts.map((p) => ({ url: recordUrl(p.url, page), size: p.size })) } : {}) };
}

/** A saved session's root (rootRecord()) as an image this page accepts, else null. No warm set: a restore has its caches. */
export function savedRoot(r: unknown, page: URL, store: string): DistroImage | null {
	const o = r as Record<string, unknown> | null;
	if (!o || typeof o !== "object" || !Number.isSafeInteger(o.size) || (o.size as number) <= 0)
		return null;
	const size = o.size as number;
	if (o.parts === undefined) {
		const url = imageUrl(o.url, page, store);
		return url ? { url, size } : null;
	}
	const parts = imageParts(o.parts, size, page, store);
	return parts && imageUrl(o.url, page, store)?.href === parts[0].url.href ? { url: parts[0].url, size, parts } : null;
}

/**
 * The image a saved session resumes on: the one its record names (`rec`,
 * rootRecord()), while the server has it (`gone` says it does not), else
 * `discard` says why it cannot. A record of no image (an older page's)
 * takes the deploy's, which the restore then checks.
 */
export async function resumeRoot(rec: unknown, deploy: DistroImage, label: string, page: URL, store: string,
    gone: (url: URL) => Promise<boolean>): Promise<{ root: DistroImage; discard?: undefined } | { discard: string }> {
	if (rec === undefined)
		return { root: deploy };
	const was = savedRoot(rec, page, store);
	if (!was)
		return { discard: `it was saved on a ${label} image this page does not take` };
	if (sameRoot(was, deploy))
		return { root: deploy };
	if (await gone(was.url))
		return { discard: `it was saved on ${label} image ${rootTag(was)}, which this site no longer has (it has ${rootTag(deploy)})` };
	return { root: was };
}

/** Whether `a` and `b` are the same image: the same URLs and sizes. */
export function sameRoot(a: DistroImage, b: DistroImage): boolean {
	const list = (d: DistroImage) => (d.parts ?? [{ url: d.url, size: d.size ?? -1 }]).map((p) => `${p.url.href} ${p.size}`).join(" ");
	return a.size === b.size && list(a) === list(b);
}

/** A short name for an image in a note: the hash in its file name, else the file name. */
export function rootTag(img: DistroImage): string {
	const name = img.url.pathname.slice(img.url.pathname.lastIndexOf("/") + 1);
	return /-([0-9a-f]{8})[0-9a-f]*[-.]/.exec(name)?.[1] ?? name;
}
