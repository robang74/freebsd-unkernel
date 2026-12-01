// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-terminals.sh: the page's terminal tabs'
// sessions (web/src/sessions.ts, the very code the page runs) against a
// booting distro image:
//   - a session opened as soon as user space runs (before rc starts kwtty)
//     waits for kwtty, and what was typed while it opened reaches the shell;
//   - a second session at once, with the size it was opened with;
//   - resize: `stty size` in the first session follows it;
//   - close: the closed session's shell is gone from the process table,
//     and the other session still runs commands;
//   - `exit` in a shell ends its session with no note (the tab goes).
// The console goes to stdout; results are "terminals-test: ..." lines,
// ending with PASS or FAIL.
//   node tests/terminals-host.ts KERNEL.wasm DISTRO.uzip

import { ConsoleRouter, createKernel, openDisk } from "../unkernel/js/node.ts";
import { ShellSession } from "../web/src/sessions.ts";

const [kernel, distro] = process.argv.slice(2);
if (!kernel || !distro) {
	process.stderr.write("usage: node tests/terminals-host.ts KERNEL.wasm DISTRO.uzip\n");
	process.exit(2);
}

function note(msg: string): void {
	process.stdout.write(`\nterminals-test: ${msg}\n`);
}

function fail(msg: string): never {
	note(`FAIL: ${msg}`);
	process.exit(1);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// User space runs from the first console output that is not the kernel's,
// as the page's ConsoleRouter tells them apart (main.ts).
let userSpace: () => void = () => {};
const userSpaceRuns = new Promise<void>((r) => { userSpace = r; });
let userAt = 0;
let exited = false;
const router = new ConsoleRouter({
	onUserOutput: () => {
		if (!userAt) userAt = performance.now();
		userSpace();
	},
});

const vm = await createKernel({
	kernel,
	initrd: null,
	cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
	memoryMiB: 1024,
	disks: [await openDisk(distro, { readOnly: true })],
	vsock: true,
	onOutput: (b: Uint8Array) => {
		process.stdout.write(b);
		router.write(b);
	},
});
void vm.exited.then((res) => {
	exited = true;
	note(`kernel exited: ${res.reason} (code ${res.code})`);
});

// A session as a tab runs it, its output collected as text.
interface Tab { s: ShellSession; out: string; size: { cols: number; rows: number }; changes: number }
function tab(cols: number, rows: number): Tab {
	const dec = new TextDecoder();
	const t: Tab = { s: null as unknown as ShellSession, out: "", size: { cols, rows }, changes: 0 };
	t.s = new ShellSession({
		ready: () => userSpaceRuns.then(() => vm),
		alive: () => !exited,
		size: () => t.size,
		output: (d) => { t.out += dec.decode(d, { stream: true }); },
		changed: () => { t.changes++; },
	});
	return t;
}

// Wait until `t`'s output has `text` after `from`.
async function until(t: Tab, text: string | RegExp, seconds: number, what: string, from = 0): Promise<void> {
	const deadline = Date.now() + seconds * 1000;
	for (;;) {
		const rest = t.out.slice(from);
		if (typeof text === "string" ? rest.includes(text) : text.test(rest)) return;
		if (exited) fail(`${what}: the kernel exited`);
		if (t.s.state === "ended") fail(`${what}: the session ended (${t.s.note || "exit"}), output ${JSON.stringify(t.out.slice(-300))}`);
		if (Date.now() > deadline) fail(`${what}: no ${String(text)} in ${seconds} s, output ${JSON.stringify(t.out.slice(-300))}`);
		await sleep(200);
	}
}

// Run `cmd` in `t`'s shell and wait for `want` in what follows.
async function run(t: Tab, cmd: string, want: string | RegExp, what: string): Promise<void> {
	const from = t.out.length;
	t.s.write(`${cmd}\r`);
	await until(t, want, 30, what, from);
}

// Opened at once, typed into while it waits for user space and kwtty.
const a = tab(80, 24);
void a.s.open();
a.s.write("echo early-$((6 * 7))\r");
await until(a, "early-42", 600, "the first session");
note(`kwtty answered ${((performance.now() - userAt) / 1000).toFixed(1)} s after user space ran`);
note("open while booting ok");
const aPid = a.s.pid ?? fail("no pid for the first session");

// A second one, at its own size.
const b = tab(100, 30);
await b.s.open();
if (b.s.state !== "open") fail(`the second session: ${b.s.state} ${b.s.note}`);
await run(b, "stty size", "30 100", "stty size in the second session");
note("second session ok");

// A resize reaches the first one's pty.
a.size = { cols: 91, rows: 33 };
a.s.resize(91, 33);
await run(a, "stty size", "33 91", "stty size after a resize");
note("resize ok");

// Closing the second hangs up its shell.
const bPid = b.s.pid ?? fail("no pid for the second session");
const changes = b.changes;
await b.s.close();
if (b.s.state !== "ended") fail(`closed session state: ${b.s.state}`);
if (b.changes !== changes) fail("close() reported a change");
for (let i = 0; ; i++) {
	const ps = await vm.exec("ps", ["-o", "pid=", "-p", String(bPid)]);
	if (ps.stdout.trim() === "") break;
	if (i >= 50) fail(`the closed session's shell ${bPid} still runs`);
	await sleep(200);
}
const alive = await vm.exec("ps", ["-o", "pid=", "-p", String(aPid)]);
if (alive.stdout.trim() !== String(aPid)) fail(`the other session's shell ${aPid} is gone`);
await run(a, "echo still-$((1 + 1))", "still-2", "the other session after a close");
note("close ok");

// The shell exiting ends its session with no note.
a.s.write("exit\r");
for (let i = 0; a.s.state !== "ended"; i++) {
	if (i >= 150) fail("exit did not end the session");
	await sleep(200);
}
if (a.s.note !== "") fail(`exit ended with a note: ${a.s.note}`);
note("exit ok");

const res = await Promise.race([
	(async () => {
		await vm.exec("shutdown", ["-p", "now"]).catch(() => undefined);
		return vm.exited;
	})(),
	sleep(120_000).then(() => fail("no shutdown in 120 s")),
]);
if (res.code !== 0) fail(`no clean shutdown: ${res.reason} (code ${res.code})`);
note("PASS");
process.exit(0);
