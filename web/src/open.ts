// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The guest's `open` and `xdg-open`: host commands (unkernel's
// js/core/commands.ts) that main.ts adds, so a program in the guest that
// opens a URL in "the browser" (a login link) reaches this page. From
// unkernel's web/src/open.ts, without its preview: an http or https URL
// opens in a new tab (noopener, noreferrer) once the user clicks Open tab
// in the question (ask.ts), with the full URL shown; one on the guest's own
// address (localhost, 127.x, 0.0.0.0, [::1], 10.0.2.15) is refused, as
// this page has no preview of the guest's servers. The guest is untrusted:
// nothing opens without the user's click, and there is no way to skip it.
import type { HostCommandContext } from "../../unkernel/js/core/commands.ts";
import { ask } from "./ask.ts";

/** Host names that are the guest itself: its loopback, and its address on the virtual network (js/core/net.ts). */
const GUEST_HOST = /^(?:localhost|.+\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|10\.0\.2\.15)$/;

/** The URL of `open URL` or `xdg-open URL` (a leading `--` is ignored; no other option), or why it is refused. */
export function parseOpen(args: readonly string[]): { url: URL } | { msg: string } {
	const rest = args[0] === "--" ? args.slice(1) : args;
	const arg = rest[0];
	if (arg === undefined)
		return { msg: "usage: open URL (an http or https URL)" };
	if (rest === args && arg.startsWith("-"))
		return { msg: `${arg}: no options here, only open URL` };
	if (rest.length > 1)
		return { msg: "one URL at a time" };
	let u: URL;
	try {
		u = new URL(arg);
	} catch {
		return { msg: `not a URL: ${arg}` };
	}
	if (u.protocol !== "http:" && u.protocol !== "https:")
		return { msg: `only http and https URLs open here, not ${u.protocol}` };
	if (u.username || u.password)
		return { msg: "a URL with a user name or password is not opened" };
	if (GUEST_HOST.test(u.hostname.replace(/\.$/, "")))
		return { msg: `the guest's own servers do not open here (this page has no preview of them): ${u.href}` };
	return { url: u };
}

/** The handler of `open` and `xdg-open`: 0 once the user clicked Open tab, else 1 with a line on stderr. */
export async function openUrl(ctx: HostCommandContext): Promise<number> {
	const fail = async (msg: string) => {
		const w = ctx.stderr.getWriter();
		try {
			await w.write(`${ctx.name}: ${msg}\n`);
		} catch {
			// The guest process is gone.
		} finally {
			w.releaseLock();
		}
		return 1;
	};
	const t = parseOpen(ctx.args);
	if ("msg" in t)
		return fail(t.msg);
	const host = t.url.hostname;
	const ok = await ask({ text: `A program in the guest asks to open a page on ${host} in a new tab:`,
	    detail: t.url.href, ok: "Open tab", no: "Cancel" }, ctx.signal);
	if (!ok || ctx.signal.aborted)
		return fail("cancelled");
	// Still in the click's task, so a popup blocker lets the tab open.
	window.open(t.url.href, "_blank", "noopener,noreferrer");
	return 0;
}
