// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The Vercel Blob store's settings for deploy/blob's scripts: BLOB_BASE_URL
// from scripts/local.env (BLOB_ENV_FILE names another file) and the token
// from ~/.config/freebsd-unkernel/blob-token (BLOB_TOKEN_FILE names another
// file), one line, mode 0600, owned by the user, on a volume that enforces
// ownership (not an external one mounted noowners). The token is not in
// local.env, which about ten scripts source (`sh -x` would print it), and
// is read here so that it is never in an argument list or a process's
// environment. Also drops the variables with which @vercel/blob would send
// the token to another API host or add headers.

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

for (const k of ["VERCEL_BLOB_API_URL", "NEXT_PUBLIC_VERCEL_BLOB_API_URL",
    "VERCEL_BLOB_PROXY_THROUGH_ALTERNATIVE_API", "BLOB_READ_WRITE_TOKEN"])
	delete process.env[k];

const BASE = /^https:\/\/([a-z0-9]+)\.public\.blob\.vercel-storage\.com$/;

export interface Store {
	base: string;		// the public URL, without a trailing slash
	token(): string;	// the token, or throws
}

// The token file's content, refusing one another user owns or the group or
// others can access (checked on the opened file, so it cannot be swapped).
function readToken(file: string): string {
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.uid !== process.getuid!())
			throw new Error(`${file} is not a regular file owned by you`);
		if (st.mode & 0o077)
			throw new Error(`${file} is accessible by group or others: chmod 600 it`);
		return readFileSync(fd, "utf8").trim();
	} finally {
		closeSync(fd);
	}
}

export function store(): Store {
	const file = process.env.BLOB_ENV_FILE ?? join(import.meta.dirname, "..", "..", "scripts", "local.env");
	const tokenFile = process.env.BLOB_TOKEN_FILE ??
	    join(homedir(), ".config", "freebsd-unkernel", "blob-token");
	const m = new Map<string, string>();
	const text = readFileSync(file, "utf8");
	for (const line of text.split("\n")) {
		const r = /^\s*(?:export\s+)?(BLOB_[A-Z_]+)=(.*?)\s*$/.exec(line);
		if (r)
			m.set(r[1], r[2].replace(/^(["'])(.*)\1$/, "$2"));
	}
	if (m.has("BLOB_READ_WRITE_TOKEN") || text.includes("vercel_blob_rw_"))
		throw new Error(`a Blob token is in ${file}: move it to ${tokenFile} (mode 0600, the token alone) and delete the line`);
	const base = (m.get("BLOB_BASE_URL") ?? "").replace(/\/$/, "");
	const b = BASE.exec(base);
	if (!b)
		throw new Error(`BLOB_BASE_URL in ${file} is not a public Vercel Blob store's URL`);
	return {
		base,
		token() {
			// vercel_blob_rw_<store id>_<secret>: the token of the store
			// BLOB_BASE_URL names, so an upload cannot go elsewhere.
			const t = readToken(tokenFile);
			const r = /^vercel_blob_rw_([A-Za-z0-9]+)_[A-Za-z0-9]+$/.exec(t);
			if (!r || r[1].toLowerCase() !== b[1])
				throw new Error(`the token in ${tokenFile} is not a token of BLOB_BASE_URL's store`);
			return t;
		},
	};
}
