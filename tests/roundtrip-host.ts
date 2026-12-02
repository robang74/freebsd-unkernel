// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-roundtrip.sh: a snapshot's round trip
// through unkernel's public SDK (PLAN.md section 3.12, part 5).
//   - Machine A boots the root image with a writable data disk (which gets
//     DATA.img.kwsnap beside it), the network (NetStack over host sockets,
//     the gateway on the host's loopback) and vsock. Its idle snapshot and
//     run-on snapshots during network and vsock traffic are taken; a
//     detachable shell sets a variable and starts `sleep 30`; nc holds a
//     TCP connection to a host server. A snapshot that stops the machine
//     is encoded to a file.
//   - The file is decoded and restored after a 15 s gap: under another
//     build it is refused; in a new instance the shell attaches with its
//     variable, `sleep 30` ends 30 s of guest time after it began (the
//     gap does not count: the monotonic clock stood still), nc's
//     connection is reset by the new network stack, fetch reaches a host
//     HTTP server without a new DHCP exchange, and the data disk holds
//     what was written before. The restored guest writes the disk, and a
//     second restore is refused.
//   - Machine B boots without a data disk: its idle snapshot's size.
// Results are "roundtrip-test: ..." lines, ending with PASS or FAIL.
//   node tests/roundtrip-host.ts KERNEL.wasm DISTRO.uzip DATA.img SNAP.file

import { readFileSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer as tcpServer, type AddressInfo, type Socket } from "node:net";
import { gzipSync } from "node:zlib";
import type { BlockDevice } from "../unkernel/js/core/block.ts";
import {
	createKernel, decodeSnapshot, directBackend, encodeSnapshot, NetStack, openDisk,
	type KernelSnapshot,
} from "../unkernel/js/node.ts";

const [kpath, distro, data, snapPath] = process.argv.slice(2);
if (!kpath || !distro || !data || !snapPath) {
	process.stderr.write("usage: node tests/roundtrip-host.ts KERNEL.wasm DISTRO.uzip DATA.img SNAP.file\n");
	process.exit(2);
}
const kernel = new Uint8Array(readFileSync(kpath));
const MIB = 1 << 20;
// Lines of the vsock stream: enough to outlast 20 snapshots.
const STREAM = 4_000_000;
let failed = false;

function note(msg: string): void {
	process.stdout.write(`\nroundtrip-test: ${msg}\n`);
}

// A failed check: the test goes on, so that one run shows every failure.
function check(ok: boolean, what: string, why: string): void {
	if (ok) note(`${what} ok`);
	else {
		note(`FAIL: ${what}: ${why}`);
		failed = true;
	}
}

function within<T>(p: Promise<T>, s: number, what: string): Promise<T> {
	let t: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([p, new Promise<T>((_, rej) => (t = setTimeout(() => rej(new Error(`${what}: no answer in ${s} s`)), s * 1000)))])
		.finally(() => clearTimeout(t));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now() / 1000;

// The host's servers on its loopback, which the guest reaches at 10.0.2.2:
// HTTP (/hello, and /blob of 1 MiB), and a TCP server that records what
// each connection sends and whether it is open.
const blob = new Uint8Array(MIB).fill(0x5a);
const http = httpServer((req, res) => {
	if (req.url === "/blob") res.end(blob);
	else res.end("roundtrip-hello\n");
});
const conns: Array<{ got: string; open: boolean }> = [];
const tcp = tcpServer((s: Socket) => {
	const c = { got: "", open: true };
	conns.push(c);
	s.on("data", (b) => (c.got += b.toString()));
	s.on("close", () => (c.open = false));
	s.on("error", () => undefined);
});
const listen = (srv: typeof http | typeof tcp) => new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as AddressInfo).port)));
const HP = await listen(http);
const TP = await listen(tcp);

// The network stack, counting the guest's DHCP requests.
class CountingNet extends NetStack {
	dhcps = 0;
	dhcp(p: Uint8Array): void {
		this.dhcps++;
		super.dhcp(p);
	}
}
const newNet = () => new CountingNet({ backend: directBackend(), hostLoopback: true });

type VM = Awaited<ReturnType<typeof createKernel>>;
type Pty = Awaited<ReturnType<VM["attach"]>>;

async function sh(vm: VM, cmd: string, s = 120): Promise<string> {
	const r = await within(vm.exec("sh", ["-c", cmd]), s, cmd);
	return String(r.stdout).trim();
}

async function boot(k: Uint8Array, disks: BlockDevice[], net: NetStack, restore?: KernelSnapshot): Promise<VM> {
	let out = "";
	const decoder = new TextDecoder();
	const vm = await createKernel({
		kernel: k, initrd: null, memoryMiB: 1024, vsock: true, disks, net, restore,
		cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
		onOutput: (b: Uint8Array) => {
			process.stdout.write(b);
			out += decoder.decode(b, { stream: true });
		},
	});
	if (!restore) {
		const deadline = Date.now() + 300_000;
		while (!out.includes("root@") && Date.now() < deadline) await sleep(200);
		if (!out.includes("root@")) throw new Error("no shell prompt in 300 s");
		for (let i = 0; i < 60 && !(await sh(vm, "ifconfig | grep 'inet 10.0.2.15' || true")); i++) await sleep(1000);
	}
	return vm;
}

// A pty's output, gathered as it comes.
function collect(p: Pty): { text: string } {
	const c = { text: "" };
	const dec = new TextDecoder();
	void (async () => {
		for await (const b of p.output) c.text += dec.decode(b, { stream: true });
	})().catch(() => undefined);
	return c;
}

// The host time (s) at which `c` first holds `text`.
async function seen(c: { text: string }, text: string, s: number): Promise<number> {
	const end = now() + s;
	while (!c.text.includes(text)) {
		if (now() > end) throw new Error(`no ${JSON.stringify(text)} in ${s} s: ${JSON.stringify(c.text.slice(-200))}`);
		await sleep(20);
	}
	return now();
}

// A snapshot's encoded and gzip sizes.
function sizes(s: KernelSnapshot, what: string): void {
	const enc = encodeSnapshot(s);
	const t0 = now();
	const gz = gzipSync(enc).byteLength;
	note(`size ${what}: memory ${s.memory.byteLength / MIB} MiB, encoded ${(enc.byteLength / MIB).toFixed(1)} MiB, ` +
		`gzip ${(gz / MIB).toFixed(1)} MiB (in ${(now() - t0).toFixed(1)} s)`);
}

// The kernel with another build id: the host's fingerprint of another build.
// It walks the module's sections (id, LEB128 size) to the custom section
// (id 0) named build_id and flips the id's last byte.
function otherBuild(b: Uint8Array): Uint8Array {
	const leb = (p: number): [number, number] => {
		let v = 0, s = 0, c;
		do {
			c = b[p++]!;
			v += (c & 0x7f) * 2 ** s;
			s += 7;
		} while (c & 0x80);
		return [v, p];
	};
	const o = new Uint8Array(b);
	for (let p = 8; p < b.length;) {
		const [size, body] = leb(p + 1);
		const end = body + size;
		if (b[p] === 0) {
			const [len, name] = leb(body);
			if (Buffer.from(b.subarray(name, name + len)).toString() === "build_id") {
				o[end - 1] = b[end - 1]! ^ 0xff;
				return o;
			}
		}
		p = end;
	}
	throw new Error("the kernel has no build_id section");
}

const roDistro = () => openDisk(distro, { readOnly: true });
const dataDisks = async () => [await roDistro(), await openDisk(data)];
let snapAt = 0, sleptFor = 0;

// A restore of `s` under kernel `k`: its refusal, or "" if it booted.
async function refused(k: Uint8Array, s: KernelSnapshot): Promise<string> {
	try {
		const vm = await boot(k, await dataDisks(), newNet(), s);
		await vm.stop().catch(() => undefined);
		return "";
	} catch (e) {
		return (e as Error).message;
	}
}

// Machine A: the session to keep, and the snapshot to a file.
let vmA: VM | undefined;
try {
	const net = newNet();
	const vm = vmA = await boot(kernel, await dataDisks(), net);
	// The DHCP count reaches the stack: the boot's exchange is counted.
	check(net.dhcps > 0, "dhcp counted", `${net.dhcps} requests at boot`);
	check((await sh(vm, `fetch -qo - http://10.0.2.2:${HP}/hello`)) === "roundtrip-hello", "fetch before", "");
	await sleep(5000);
	const t0 = now();
	sizes(await within(vm.snapshot({ dropCaches: true }), 60, "idle snapshot"), "idle, data disk");
	note(`idle snapshot taken in ${(now() - t0).toFixed(2)} s`);

	// Run-on snapshots during network (a fetch loop) and vsock (a stream
	// to the host) traffic: the host's -EBUSY for frames or vsock requests
	// in flight would refuse them. The stream outlasts the snapshots, and
	// fetches complete between them.
	await sh(vm, `daemon -p /tmp/fl.pid sh -c 'while :; do fetch -qo /dev/null http://10.0.2.2:${HP}/blob; done'`);
	let streaming = true;
	const stream = vm.exec("sh", ["-c", `yes roundtrip | head -n ${STREAM}`]);
	void stream.finally(() => (streaming = false)).catch(() => undefined);
	await sleep(1000);
	const opened = net.stats.tcpOpened;
	let taken = 0;
	const why: string[] = [];
	for (let i = 0; i < 20; i++) {
		try {
			await within(vm.snapshot(), 60, "snapshot");
			taken++;
		} catch (e) {
			why.push((e as Error).message);
		}
		await sleep(100);
	}
	const fetches = net.stats.tcpOpened - opened, overlap = streaming;
	const lines = String((await within(stream, 600, "stream")).stdout).split("\n").filter((l) => l === "roundtrip").length;
	await sh(vm, "kill $(cat /tmp/fl.pid)");
	note(`during traffic: ${taken} of 20 snapshots taken; ${why.join("; ") || "none refused"}; ` +
		`${fetches} fetches meanwhile; stream ${lines} lines, ${overlap ? "still running" : "ended"} after the last`);
	check(taken === 20, "snapshots during traffic", why[0] ?? "");
	check(fetches > 0 && overlap, "traffic during the snapshots", `${fetches} fetches, stream ${overlap ? "running" : "ended"}`);
	check(lines === STREAM, "stream intact", `${lines} lines`);

	// The TCP connection, the disk's content and the detachable shell.
	await sh(vm, "mkfifo /tmp/ncin && daemon sh -c 'exec sleep 100000 > /tmp/ncin' &&" +
		` daemon -o /tmp/nc.out sh -c 'nc 10.0.2.2 ${TP} < /tmp/ncin; echo nc-exit=$?' && sleep 1 &&` +
		" echo before > /tmp/ncin && echo roundtrip-data > /data/rt.txt");
	for (let i = 0; i < 50 && !conns[0]?.got.includes("before"); i++) await sleep(100);
	const est = await sh(vm, `cat /tmp/nc.out; netstat -an -p tcp | grep -c '10.0.2.2.${TP} .*ESTABLISHED'`);
	check(conns.length === 1 && conns[0]!.got === "before\n" && est === "1", "tcp before",
		`${JSON.stringify(conns)} ${JSON.stringify(est)}`);
	const shell = await within(vm.spawn("sh", [], { detachable: true }), 30, "spawn detachable sh");
	const out = collect(shell);
	await shell.write("X=kept42; echo start-$((2+2)); sleep 30; echo slept-$((1+1))\n");
	const began = await seen(out, "start-4", 30);
	await sleep(8000);
	const snap = await within(vm.snapshot({ stop: true }), 60, "snapshot stop");
	snapAt = now();
	sleptFor = snapAt - began;
	note(`snapshot: ${sleptFor.toFixed(2)} s into the sleep; ttys ${JSON.stringify(snap.ttys?.map((t) => t.id))}`);
	sizes(snap, "busy, data disk");
	const enc = encodeSnapshot(snap);
	writeFileSync(snapPath, enc);
	note(`encoded to ${snapPath}: ${enc.byteLength} bytes`);
} catch (e) {
	check(false, "machine A", (e as Error).stack ?? String(e));
} finally {
	await vmA?.stop().catch(() => undefined);
}

// The restores, 15 s later, from the file.
if (snapAt) try {
	await sleep(15_000);
	const s = decodeSnapshot(new Uint8Array(readFileSync(snapPath)));
	check(s.ttys?.length === 1, "decoded", `ttys ${JSON.stringify(s.ttys)}`);

	// Under another build: refused.
	const other = await refused(otherBuild(kernel), s);
	note(`another build: ${other}`);
	check(/another kernel build/.test(other), "another build refused", other || "it booted");

	const net = newNet();
	const tr = now();
	let vm: VM | undefined;
	try {
		vm = await boot(kernel, await dataDisks(), net, s);
		const shell = await within(vm.attach(s.ttys![0]!), 30, "attach");
		note(`restore: attached ${(now() - tr).toFixed(2)} s after the restore began`);
		const out = collect(shell);
		const done = await seen(out, "slept-2", 60);
		// On time: the 30 s count the guest's monotonic clock, which stood
		// still from the snapshot to the restore.
		const late = done - (tr + 30 - sleptFor);
		note(`sleep 30 ended ${(done - tr).toFixed(2)} s after the restore, ${late.toFixed(2)} s off guest time` +
			` (${(done - snapAt).toFixed(1)} s of host time after the snapshot)`);
		check(late > -1 && late < 3, "sleep on time", `${late.toFixed(2)} s off`);
		await shell.write("echo x=$X\n");
		await seen(out, "x=kept42", 30).then(() => check(true, "shell variable", ""),
			(e: Error) => check(false, "shell variable", e.message));

		// The guest's end is still established: only its next segment
		// meets the new stack, which answers with a RST.
		const tcpKept = await sh(vm, `netstat -an -p tcp | grep -c '10.0.2.2.${TP} .*ESTABLISHED'`);
		const tcpAfter = await sh(vm, "echo after > /tmp/ncin; sleep 2; cat /tmp/nc.out;" +
			` netstat -an -p tcp | grep '10.0.2.2.${TP} ' || echo no-connection`);
		note(`tcp after: kept ${tcpKept}, then ${JSON.stringify(tcpAfter)}; host side ${JSON.stringify(conns)}`);
		check(tcpKept === "1" && /nc-exit=/.test(tcpAfter) && /no-connection/.test(tcpAfter) && !conns.some((c) => c.got.includes("after")),
			"tcp reset", tcpAfter);

		const t1 = now();
		const got = await sh(vm, `fetch -qo - http://10.0.2.2:${HP}/hello`, 60);
		note(`fetch after the restore: ${JSON.stringify(got)} in ${(now() - t1).toFixed(2)} s; DHCP requests ${net.dhcps}`);
		check(got === "roundtrip-hello", "fetch after", got);
		check(net.dhcps === 0, "no new DHCP", `${net.dhcps} requests`);
		check((await sh(vm, "cat /data/rt.txt")) === "roundtrip-data", "data disk content", "");
		await sh(vm, "echo written >> /data/rt.txt && sync");
	} catch (e) {
		check(false, "restore", (e as Error).stack ?? String(e));
	} finally {
		await vm?.stop().catch(() => undefined);
	}

	// After the restored guest wrote the data disk: refused.
	const again = await refused(kernel, s);
	note(`after a write: ${again}`);
	check(/was written after the snapshot/.test(again), "written disk refused", again || "it booted");
} catch (e) {
	check(false, "restores", (e as Error).stack ?? String(e));
}

// Machine B: no data disk, idle.
try {
	const vm = await boot(kernel, [await roDistro()], newNet());
	await sleep(5000);
	sizes(await within(vm.snapshot({ dropCaches: true }), 60, "idle snapshot"), "idle, no data disk");
	await vm.stop().catch(() => undefined);
} catch (e) {
	check(false, "machine B", (e as Error).stack ?? String(e));
}

http.close();
tcp.close();
note(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
