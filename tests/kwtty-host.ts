// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-kwtty.sh: boot the kernel with the distro
// image and drive the guest's kwtty (guest/kwtty, rc.d/kwtty) through
// unkernel's SDK (js/core/tty.ts):
//   - vm.exec: output, exit status, stdin through to cat, stderr, and the
//     default user (root);
//   - vm.spawn on a pty: `stty size` reports the size the host asked for;
//   - a detachable session (vm.spawn, detachable) that vm.attach takes
//     over, and its socket file in /var/run/kwtty, gone at its end;
//   - vm.connect: bytes both ways through a guest TCP listener (nc -l).
// The console goes to stdout; results are "kwtty-test: ..." lines, ending
// with PASS or FAIL.
//   node tests/kwtty-host.ts KERNEL.wasm DISTRO.uzip

import { createKernel, openDisk, type VsockConnection } from "../unkernel/js/node.ts";

const [kernel, distro] = process.argv.slice(2);
if (!kernel || !distro) {
	process.stderr.write("usage: node tests/kwtty-host.ts KERNEL.wasm DISTRO.uzip\n");
	process.exit(2);
}

const decoder = new TextDecoder();
let out = "";
let waiters: Array<() => void> = [];
let exited = false;

function note(msg: string): void {
	process.stdout.write(`\nkwtty-test: ${msg}\n`);
}

function fail(msg: string): never {
	note(`FAIL: ${msg}`);
	process.exit(1);
}

// Fail with `what` if `p` takes longer than `seconds`.
async function within<T>(p: Promise<T>, seconds: number, what: string): Promise<T> {
	let t: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		t = setTimeout(() => reject(new Error(`timed out after ${seconds} s`)), seconds * 1000);
	});
	try {
		return await Promise.race([p, timeout]);
	} catch (e) {
		fail(`${what}: ${(e as Error).message}`);
	} finally {
		clearTimeout(t);
	}
}

// Wait until the console has `text` (after `from`).
async function consoleHas(text: string, seconds: number, from = 0): Promise<void> {
	const deadline = Date.now() + seconds * 1000;
	while (out.indexOf(text, from) < 0) {
		if (exited) fail(`the kernel exited (waiting for "${text}")`);
		if (Date.now() > deadline) fail(`no "${text}" on the console in ${seconds} s`);
		await new Promise<void>((r) => {
			waiters.push(r);
			setTimeout(r, 500);
		});
	}
}

// Read `stream` until it has `text`, or fail after `seconds`.
async function readUntil(stream: ReadableStream<Uint8Array>, text: string, seconds: number, what: string): Promise<string> {
	const reader = stream.getReader();
	let got = "";
	const dec = new TextDecoder();
	await within(
		(async () => {
			while (!got.includes(text)) {
				const { value, done } = await reader.read();
				if (done) throw new Error(`ended with ${JSON.stringify(got)}`);
				got += dec.decode(value, { stream: true });
			}
		})(),
		seconds,
		what,
	);
	reader.releaseLock();
	return got;
}

const vm = await createKernel({
	kernel,
	initrd: null,
	cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
	memoryMiB: 1024,
	disks: [await openDisk(distro, { readOnly: true })],
	vsock: true,
	onOutput: (b: Uint8Array) => {
		process.stdout.write(b);
		out += decoder.decode(b, { stream: true });
		const w = waiters;
		waiters = [];
		for (const r of w) r();
	},
});
void vm.exited.then((res) => {
	exited = true;
	note(`kernel exited: ${res.reason} (code ${res.code})`);
});

// The SDK's sessions connect through vm.vsock: keep the last connection,
// to reset it as a snapshot restore does.
const vsock = vm.vsock ?? fail("the instance has no vsock");
let lastConn: VsockConnection | undefined;
const connect = vsock.connect.bind(vsock);
vsock.connect = async (...a: Parameters<typeof connect>) => (lastConn = await connect(...a));

// rc.d/kwtty runs before LOGIN: by the console's prompt it serves.
await consoleHas("root@", 300);

// exec: output and a clean exit.
const echo = await within(vm.exec("echo", ["hello", "kwtty"]), 60, "exec echo");
if (echo.stdout !== "hello kwtty\n" || echo.exitCode !== 0)
	fail(`exec echo: ${JSON.stringify(echo)}`);
note("exec echo ok");

// exec: an exit status.
const st = await within(vm.exec("sh", ["-c", "exit 7"]), 30, "exec exit 7");
if (st.exitCode !== 7) fail(`exec exit 7: exit code ${st.exitCode}`);
note("exec status ok");

// exec: stdin through to cat, which ends at its EOF.
const input = "line one\nline two\n".repeat(1000);
const cat = await within(vm.exec("cat", [], { input }), 60, "exec cat");
if (cat.stdout !== input || cat.exitCode !== 0)
	fail(`exec cat: ${cat.stdout.length} of ${input.length} bytes, exit code ${cat.exitCode}`);
note("exec stdin ok");

// exec: stderr apart from stdout.
const err = await within(vm.exec("sh", ["-c", "echo out; echo oops >&2; exit 3"]), 30, "exec stderr");
if (err.stdout !== "out\n" || err.stderr !== "oops\n" || err.exitCode !== 3)
	fail(`exec stderr: ${JSON.stringify(err)}`);
note("exec stderr ok");

// The default user is root, with root's environment.
const who = await within(vm.exec("sh", ["-c", 'echo "$(id -un) $HOME $USER"']), 30, "exec id");
if (who.stdout !== "root /root root\n") fail(`exec id: ${JSON.stringify(who.stdout)}`);
note("exec user ok");

// USER: another user, with its login name (getlogin) too.
const nobody = await within(vm.exec("sh", ["-c", 'echo "$(id -un) $(logname) $USER"'], { user: "nobody" }), 30, "exec as nobody");
if (nobody.stdout !== "nobody nobody nobody\n") fail(`exec as nobody: ${JSON.stringify(nobody)}`);
note("exec other user ok");

// A pty of the size asked for. `ended` waits for the output's end.
const pty = await within(vm.spawn("stty", ["size"], { cols: 91, rows: 33 }), 30, "spawn stty");
let size = "";
await within(
	(async () => {
		for await (const c of pty.output) size += decoder.decode(c, { stream: true });
	})(),
	30,
	"stty size output",
);
if (!/^33 91\r?\n/.test(size)) fail(`stty size: ${JSON.stringify(size)}`);
const end = await within(pty.ended, 30, "stty exit");
if (end.type !== "exit" || end.code !== 0) fail(`stty ended: ${JSON.stringify(end)}`);
note("pty size ok");

// A detachable session (its socket a file in /var/run/kwtty): attach()
// takes it over from the first connection, which then ends; the session
// goes on, and its socket goes when it ends.
const d1 = await within(vm.spawn("cat", [], { detachable: true }), 30, "spawn detachable cat");
const id = d1.sessionId ?? fail("no session id: the guest has no DETACH");
await d1.write("one\n");
await readUntil(d1.output, "one\r\n", 30, "detachable cat echo");
let d2 = await within(vm.attach(id, { replay: false }), 30, "attach");
const d2conn = lastConn ?? fail("no connection seen");
await within(
	(async () => {
		for await (const _ of d1.output);
		await d1.ended.catch(() => undefined);
	})(),
	30,
	"the first connection's end",
);
await d2.write("two\n");
await readUntil(d2.output, "two\r\n", 30, "attached cat echo");
const files = await within(vm.exec("ls", ["/var/run/kwtty"]), 30, "ls /var/run/kwtty");
if (files.stdout !== `${id}\n`) fail(`/var/run/kwtty: ${JSON.stringify(files.stdout)}`);
// A reset detaches the session (no hangup); attach() takes it again.
d2conn.reset();
await within(
	(async () => {
		for await (const _ of d2.output);
		await d2.ended.catch(() => undefined);
	})(),
	30,
	"the reset connection's end",
);
d2 = await within(vm.attach(id, { replay: false }), 30, "attach after a reset");
await d2.write("three\n");
await readUntil(d2.output, "three\r\n", 30, "cat echo after a reset");
d2.kill("KILL");
await within(
	(async () => {
		for await (const _ of d2.output);
		await d2.ended.catch(() => undefined);
	})(),
	30,
	"the attached session's end",
);
const gone = await vm.attach(id).then(() => "attached", (e: { code?: string }) => e.code);
if (gone !== "ENOENT") fail(`attach to an ended session: ${gone}, not ENOENT`);
const left = await within(vm.exec("ls", ["-A", "/var/run/kwtty"]), 30, "ls /var/run/kwtty");
if (left.stdout !== "") fail(`/var/run/kwtty after the end: ${JSON.stringify(left.stdout)}`);
note("detach ok");

// connect: a guest TCP listener (nc -l), bytes both ways.
const nc = await within(vm.spawn("nc", ["-4", "-l", "127.0.0.1", "7777"], { pty: false }), 30, "spawn nc");
let sock;
for (let i = 0; ; i++) {
	try {
		sock = await vm.connect(7777);
		break;
	} catch (e) {
		if (i >= 20) fail(`connect 7777: ${(e as Error).message}`);
		await new Promise((r) => setTimeout(r, 500));
	}
}
const sw = sock.writable.getWriter();
await sw.write(new TextEncoder().encode("ping from host\n"));
await readUntil(nc.stdout, "ping from host\n", 30, "nc got the host's bytes");
const nw = nc.stdin.getWriter();
await nw.write("pong from guest\n");
await readUntil(sock.readable, "pong from guest\n", 30, "host got the guest's bytes");
await sw.close();
await nw.close();
// nc exits at the connection's end; `ended` waits for its outputs' ends.
await within(
	Promise.all([nc.stdout, nc.stderr].map(async (r) => {
		for await (const _ of r);
	})),
	30,
	"nc output end",
);
const ncEnd = await within(nc.ended, 30, "nc exit");
if (ncEnd.type !== "exit") fail(`nc ended: ${JSON.stringify(ncEnd)}`);
note("connect ok");

const res = await within(
	(async () => {
		await vm.exec("shutdown", ["-p", "now"]).catch(() => undefined);
		return vm.exited;
	})(),
	120,
	"shutdown",
);
if (res.code !== 0) fail(`no clean shutdown: ${res.reason} (code ${res.code})`);
note("PASS");
process.exit(0);
