// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Delete a test object from the Vercel Blob store, for scripts/test-blob.sh.
// Only names under test/: a deploy never deletes (a running tab keeps its
// image), and nothing else here does.
//   node deploy/blob/del-test.ts test/NAME   (an object, or a part, publish.ts)
// The store and its token come from deploy/blob/env.ts.

import { del } from "@vercel/blob";
import { store } from "./env.ts";

const name = process.argv[2] ?? "";
if (!/^test\/[a-z]+-[0-9a-f]{16}(-[0-9]+-[0-9]+\.part|\.[a-z]+)$/.test(name)) {
	console.error(`blob-del-test: not a test object: ${JSON.stringify(name)}`);
	process.exit(1);
}
let token = "";
try {
	const s = store();
	token = s.token();
	await del(`${s.base}/${name}`, { token });
} catch (e) {
	const msg = (e as Error).message;
	console.error(`blob-del-test: ${token ? msg.split(token).join("<token>") : msg}`);
	process.exit(1);
}
