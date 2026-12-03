// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The Vercel Blob store's settings for deploy/blob's scripts: BLOB_BASE_URL
// and BLOB_READ_WRITE_TOKEN from scripts/local.env (BLOB_ENV_FILE names
// another file), read here so that the token is never in an argument list
// or a process's environment. Also drops the variables with which
// @vercel/blob would send the token to another API host or add headers.

import { readFileSync } from "node:fs";
import { join } from "node:path";

for (const k of ["VERCEL_BLOB_API_URL", "NEXT_PUBLIC_VERCEL_BLOB_API_URL",
    "VERCEL_BLOB_PROXY_THROUGH_ALTERNATIVE_API", "BLOB_READ_WRITE_TOKEN"])
	delete process.env[k];

const BASE = /^https:\/\/([a-z0-9]+)\.public\.blob\.vercel-storage\.com$/;

export interface Store {
	base: string;		// the public URL, without a trailing slash
	token(): string;	// the token, or throws
}

export function store(): Store {
	const file = process.env.BLOB_ENV_FILE ?? join(import.meta.dirname, "..", "..", "scripts", "local.env");
	const m = new Map<string, string>();
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const r = /^\s*(?:export\s+)?(BLOB_[A-Z_]+)=(.*?)\s*$/.exec(line);
		if (r)
			m.set(r[1], r[2].replace(/^(["'])(.*)\1$/, "$2"));
	}
	const base = (m.get("BLOB_BASE_URL") ?? "").replace(/\/$/, "");
	const b = BASE.exec(base);
	if (!b)
		throw new Error(`BLOB_BASE_URL in ${file} is not a public Vercel Blob store's URL`);
	return {
		base,
		token() {
			// vercel_blob_rw_<store id>_<secret>: the token of the store
			// BLOB_BASE_URL names, so an upload cannot go elsewhere.
			const t = m.get("BLOB_READ_WRITE_TOKEN") ?? "";
			const r = /^vercel_blob_rw_([A-Za-z0-9]+)_[A-Za-z0-9]+$/.exec(t);
			if (!r || r[1].toLowerCase() !== b[1])
				throw new Error(`BLOB_READ_WRITE_TOKEN in ${file} is not a token of BLOB_BASE_URL's store`);
			return t;
		},
	};
}
