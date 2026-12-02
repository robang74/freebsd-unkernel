// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-wlprereq.sh: boot the kernel with the
// distro image and a tar of tests/wltest on the second disk, listen on
// the vsock ports wltest dials, and run it:
//   - port 7000 echoes a connection back until the guest shuts down its
//     side, then closes, as the page answers the relay's link;
//   - port 7001 has no listener, so the guest's connect is refused;
//   - port 7002 writes "bye" and closes, as a page that goes away.
// The console goes to stdout; wltest prints "wltest: PASS|FAIL <check>"
// lines and "wltest: done, <n> failed"; this program ends with
// "wlprereq-test: PASS" or "wlprereq-test: FAIL".
//   node tests/wlprereq-host.ts KERNEL.wasm DISTRO.uzip WLTEST.tar

import { createKernel, openDisk, type VsockConnection } from "../unkernel/js/node.ts";

const [kernel, distro, tar] = process.argv.slice(2);
if (!kernel || !distro || !tar) {
	process.stderr.write("usage: node tests/wlprereq-host.ts KERNEL.wasm DISTRO.uzip WLTEST.tar\n");
	process.exit(2);
}

const decoder = new TextDecoder();
let out = "";
let waiters: Array<() => void> = [];
let exited = false;

function note(msg: string): void {
	process.stdout.write(`\nwlprereq-test: ${msg}\n`);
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
		if (out.indexOf(`\n${text}`, from) >= 0) return;
		if (exited) fail(`the kernel exited (waiting for "${text}")`);
		if (Date.now() > deadline) fail(`no "${text}" on the console in ${seconds} s`);
		await new Promise<void>((r) => {
			waiters.push(r);
			setTimeout(r, 500);
		});
	}
}

async function echoServer(conn: VsockConnection): Promise<void> {
	const w = conn.writable.getWriter();
	try {
		for await (const c of conn.readable) await w.write(c);
		await w.close();
	} catch (e) {
		note(`host echo: ${(e as Error).message}`);
	}
}

async function byeServer(conn: VsockConnection): Promise<void> {
	const w = conn.writable.getWriter();
	try {
		await w.write(new TextEncoder().encode("bye"));
		w.releaseLock();
		conn.close();
	} catch (e) {
		note(`host bye: ${(e as Error).message}`);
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

const echo = vsock.listen(7000, (conn) => void echoServer(conn));
const bye = vsock.listen(7002, (conn) => void byeServer(conn));
mark = out.length;
type("/tmp/wltest all 7000 7001 7002\n");
await line("wltest: done", 300, mark);
echo.close();
bye.close();
const failed = out.slice(mark).match(/\nwltest: done, (\d+) failed/);
if (!failed || failed[1] !== "0") fail(`wltest: ${failed ? failed[1] : "?"} checks failed`);

type("shutdown -p now\n");
const res = await Promise.race([vm.exited, new Promise<null>((r) => setTimeout(() => r(null), 120000))]);
if (!res || res.code !== 0) fail(`no clean shutdown: ${res ? `${res.reason} (code ${res.code})` : "timeout"}`);
note("PASS");
process.exit(0);
