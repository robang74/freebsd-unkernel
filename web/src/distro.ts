// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The root images (PLAN.md 3.15): Minimal, the default, and Desktop, with
// the Wayland and X stack and Mesa installed. A deploy lists them in
// build.json's `distros` (scripts/deploy-pages.sh): Minimal beside the
// page, Desktop on Vercel Blob (over GitHub Pages' file limit), each named
// by its content hash and with its size, which the page passes to the disk
// since Blob does not let the page read Content-Range (HttpBaseOptions.size).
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
// whose URL is anything but a file beside the page or a file at the top of
// this deploy's store is ignored. The store is the origin of BLOB_BASE_URL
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

/** A root image this site has: its URL and, from build.json, its size. */
export interface DistroImage { url: URL; size?: number }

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
		const url = imageUrl(o.url, page, store);
		if (url)
			out.set(o.name, { url, size: o.size as number });
	}
	if (!out.has("minimal"))
		out.set("minimal", { url: new URL(plainName(b?.files?.root) ?? "minimal.uzip", page) });
	return out;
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
