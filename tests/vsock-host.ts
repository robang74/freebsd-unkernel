// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-vsock.sh: boot the kernel with the distro
// image and a tar of tests/vsocktest on the second disk, then drive
// AF_VSOCK both ways through unkernel's SDK (vm.vsock, js/core/vsock.ts):
//   - the host connects to a guest listener and echoes 1 MiB through it;
//   - the guest connects to a host listener and echoes 1 MiB through it,
//     while the host refuses every third packet for now (-EAGAIN);
//   - shutdown(SHUT_RDWR) in the guest ends the connection without error;
//   - a connect to a port nobody listens on is refused, both ways.
// The console goes to stdout; results are "vsock-test: ..." lines, ending
// with PASS or FAIL.
//   node tests/vsock-host.ts KERNEL.wasm DISTRO.uzip VSOCKTEST.tar

import { createKernel, openDisk, type VsockConnection } from "../unkernel/js/node.ts";

const [kernel, distro, tar] = process.argv.slice(2);
if (!kernel || !distro || !tar) {
	process.stderr.write("usage: node tests/vsock-host.ts KERNEL.wasm DISTRO.uzip VSOCKTEST.tar\n");
	process.exit(2);
}

const MIB = 1024 * 1024;
const decoder = new TextDecoder();
let out = "";
let waiters: Array<() => void> = [];
let exited = false;

function note(msg: string): void {
	process.stdout.write(`\nvsock-test: ${msg}\n`);
}

function fail(msg: string): never {
	note(`FAIL: ${msg}`);
	process.exit(1);
}

// Wait until the console has a line starting with `text` (after `from`),
// so that the echo of a typed command does not count.
async function line(text: string, seconds: number, from = 0): Promise<void> {
	const deadline = Date.now() + seconds * 1000;
	for (;;) {
		const i = out.indexOf(`\n${text}`, from);
		if (i >= 0) return;
		if (out.indexOf("\nvsocktest: FAIL", from) >= 0) fail("the guest program failed");
		if (exited) fail(`the kernel exited (waiting for "${text}")`);
		if (Date.now() > deadline) fail(`no "${text}" on the console in ${seconds} s`);
		await new Promise<void>((r) => {
			waiters.push(r);
			setTimeout(r, 500);
		});
	}
}

// Bytes without short periods, so misordered or repeated packets show.
function pattern(len: number, seed: number): Uint8Array {
	const b = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		let x = Math.imul(i + seed * 0x10000, 0x9e3779b1);
		x ^= x >>> 15;
		x = Math.imul(x, 0x85ebca77);
		b[i] = (x >>> 13) & 0xff;
	}
	return b;
}

// Send `data` and read the echo at the same time; the echo must match.
async function echoThrough(conn: VsockConnection, data: Uint8Array): Promise<void> {
	const w = conn.writable.getWriter();
	const send = (async () => {
		for (let at = 0; at < data.length; at += 65536) await w.write(data.subarray(at, at + 65536));
		await w.close();
	})();
	const chunks: Uint8Array[] = [];
	let got = 0;
	for await (const c of conn.readable) {
		chunks.push(c);
		got += c.length;
	}
	await send;
	if (got !== data.length) fail(`echo: ${got} of ${data.length} bytes back`);
	const back = new Uint8Array(got);
	let at = 0;
	for (const c of chunks) {
		back.set(c, at);
		at += c.length;
	}
	if (Buffer.compare(back, data) !== 0) fail("echo: different bytes back");
}

// Echo a guest connection back to it.
async function echoServer(conn: VsockConnection): Promise<void> {
	const w = conn.writable.getWriter();
	try {
		for await (const c of conn.readable) await w.write(c);
		await w.close();
	} catch (e) {
		note(`host echo: ${(e as Error).message}`);
	}
}

const vm = await createKernel({
	kernel,
	initrd: null,
	cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
	memoryMiB: 1024,
	disks: [await openDisk(distro, { readOnly: true }), await openDisk(tar, { readOnly: true })],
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
const type = (s: string) => vm.write(new TextEncoder().encode(s));
const vsock = vm.vsock ?? fail("the instance has no vsock");

await line("root@", 300);
let mark = out.length;
type("tar xf /dev/kwblk1 -C /tmp && echo untar-ok\n");
await line("untar-ok", 30, mark);

// Host to guest: connect to a guest listener, echo 1 MiB.
mark = out.length;
type("/tmp/vsocktest listen 5000\n");
await line("vsocktest: listening 5000", 30, mark);
const c1 = await vsock.connect(5000).catch((e: Error) => fail(`connect to guest port 5000: ${e.message}`));
await echoThrough(c1, pattern(MIB, 1));
await line("vsocktest: echoed 1048576", 60, mark);
const how1 = await Promise.race([c1.closed, new Promise((r) => setTimeout(() => r("open"), 20000))]);
if (how1 !== "closed") fail(`host-to-guest connection ended as ${how1}`);
note("host-to-guest echo ok");

// Guest to host: the guest connects to a host listener, echoes 1 MiB.
// The host refuses every third packet for now (-EAGAIN): the kernel
// must queue it and what follows, in order, and send them again.
const dev = vm.kernel.vsock;
let nth = 0;
dev.refuse = () => ++nth % 3 === 0;
const listener = vsock.listen(6000, (conn) => void echoServer(conn));
mark = out.length;
type("/tmp/vsocktest connect 2 6000 1048576\n");
await line("vsocktest: connect-ok 1048576", 120, mark);
dev.refuse = undefined;
// A guest shutdown(SHUT_RDWR) is an orderly end: the host's RST does
// not turn it into a reset.
mark = out.length;
type("/tmp/vsocktest shutdown 2 6000\n");
await line("vsocktest: shutdown-ok", 30, mark);
note("orderly shutdown ok");
listener.close();
if (dev.stats.refused === 0) fail("the host refused no packet");
note(`guest-to-host echo ok (${dev.stats.refused} packets refused once)`);

// Refused both ways.
const refused = await vsock.connect(5001).then(() => "connected", (e: { code?: string }) => e.code);
if (refused !== "ECONNREFUSED") fail(`host connect to guest port 5001: ${refused}, not ECONNREFUSED`);
mark = out.length;
type("/tmp/vsocktest refused 2 6001\n");
await line("vsocktest: refused-ok", 30, mark);
note("refused both ways ok");

if (out.includes("\nvsocktest: FAIL")) fail("the guest program failed");
mark = out.length;
type("shutdown -p now\n");
const res = await Promise.race([vm.exited, new Promise<null>((r) => setTimeout(() => r(null), 120000))]);
if (!res || res.code !== 0) fail(`no clean shutdown: ${res ? `${res.reason} (code ${res.code})` : "timeout"}`);
note("PASS");
process.exit(0);
