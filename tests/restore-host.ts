// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-restore.sh: snapshot and restore
// (PLAN.md section 3.12, part 4), under unkernel's SDK.
//   - Machine A (the root image and a tar with tests/restoretest): a file
//     in /tmp and a process holding a 64 MiB pattern; snapshots that run
//     on measure the free map: 200 MiB of random data in a tmpfs grows the
//     snapshot by about that (must differ), and once removed does not.
//     Then a snapshot that stops the machine (it syncs first: IRQ 11).
//   - Two restores of it, each in a new instance, 15 s later: the file and
//     the pattern are intact, `date` is the host's, a kwtty session open at
//     the snapshot is gone (its connection was reset), and /dev/random,
//     kern.arandom and a new process's arc4random differ between the two,
//     while a value the guest drew before the snapshot is the same in both
//     (the reseed after the restore is what makes them differ).
//   - Machine B (with a data disk whose requests end later, as the
//     browser's backends do): snapshots during dd to the disk are taken,
//     since the kernel waits at its point until kwblk has nothing in flight.
//   - kw_resume sets every mutable global of the module.
// Results are "restore-test: ..." lines, ending with PASS or FAIL.
//   node tests/restore-host.ts KERNEL.wasm DISTRO.uzip TESTS.tar DATA.img

import { readFileSync } from "node:fs";
import type { BlockDevice } from "../unkernel/js/core/block.ts";
import { createKernel, openDisk, FileDisk, type KernelSnapshot } from "../unkernel/js/node.ts";

const [kpath, distro, tests, data] = process.argv.slice(2);
if (!kpath || !distro || !tests || !data) {
	process.stderr.write("usage: node tests/restore-host.ts KERNEL.wasm DISTRO.uzip TESTS.tar DATA.img\n");
	process.exit(2);
}
const kernel = new Uint8Array(readFileSync(kpath));
const MIB = 1 << 20;
let failed = false;

function note(msg: string): void {
	process.stdout.write(`\nrestore-test: ${msg}\n`);
}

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

// The snapshot's content: its pages that are not all zero, in MiB.
function contentMiB(s: KernelSnapshot): number {
	const m = s.memory;
	const w = new BigUint64Array(m.buffer, m.byteOffset, m.byteLength / 8);
	let pages = 0;
	for (let p = 0; p < w.length; p += 512) {
		for (let i = p; i < p + 512; i++)
			if (w[i] !== 0n) {
				pages++;
				break;
			}
	}
	return Math.round((pages * 4096) / MIB);
}

// A disk whose requests end 5 ms after they are made, as the browser's
// (HTTP ranges, the IndexedDB overlay) end later than the submit.
class LaterDisk implements BlockDevice {
	readonly d: FileDisk;
	constructor(d: FileDisk) {
		this.d = d;
	}
	get size() { return this.d.size; }
	get flags() { return this.d.flags; }
	get persistent() { return this.d.persistent; }
	get flushSeq() { return this.d.flushSeq; }
	whenFlushed(after: number) { return this.d.whenFlushed(after); }
	#later<T>(f: () => T): Promise<T> {
		return new Promise((r) => setTimeout(() => r(f()), 5));
	}
	read(off: number, views: Uint8Array[]) { return this.#later(() => this.d.read(off, views)); }
	write(off: number, views: Uint8Array[]) { return this.#later(() => this.d.write(off, views)); }
	flush() { return this.#later(() => this.d.flush()); }
	snapshotState() { return this.d.snapshotState(); }
	snapshotSeal() { return this.d.snapshotSeal(); }
}

type VM = Awaited<ReturnType<typeof createKernel>>;

async function sh(vm: VM, cmd: string, s = 120): Promise<string> {
	const r = await within(vm.exec("sh", ["-c", cmd]), s, cmd);
	return String(r.stdout).trim();
}

async function boot(disks: BlockDevice[], restore?: KernelSnapshot): Promise<VM> {
	let out = "";
	const decoder = new TextDecoder();
	const vm = await createKernel({
		kernel, initrd: null, memoryMiB: 1024, vsock: true, disks, restore,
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
	}
	return vm;
}

const roDisks = async () => [await openDisk(distro, { readOnly: true }), await openDisk(tests, { readOnly: true })];

// What a restore reads; the random values must differ between restores.
interface Reads { keep: string; hold: string; skew: number; session: string; random: string; arandom: string; arc4: string; saved: string }

async function restoreOnce(s: KernelSnapshot, n: number): Promise<Reads | null> {
	const t0 = performance.now();
	let vm: VM;
	try {
		vm = await boot(await roDisks(), s);
	} catch (e) {
		check(false, `restore ${n}`, (e as Error).message);
		return null;
	}
	try {
		const echo = await sh(vm, "echo alive", 60);
		note(`restore ${n}: first command after ${Math.round(performance.now() - t0)} ms`);
		check(echo === "alive", `restore ${n} runs`, echo);
		const r: Reads = {
			keep: await sh(vm, "cat /tmp/keep.txt"),
			hold: await sh(vm, "kill -USR1 $(cat /tmp/hold.pid) && sleep 2 && tail -1 /tmp/hold.out"),
			skew: Number(await sh(vm, "date +%s")) - Date.now() / 1000,
			session: await sh(vm, "sleep 3; pgrep -f 'sleep 600[0]' || echo none"),
			random: await sh(vm, "dd if=/dev/random bs=32 count=1 2>/dev/null | od -An -tx1 | tr -d ' \\n'"),
			arandom: await sh(vm, "/tmp/restoretest arandom"),
			arc4: await sh(vm, "/tmp/restoretest arc4"),
			saved: await sh(vm, "cat /tmp/saved"),
		};
		note(`restore ${n}: ${JSON.stringify(r)}`);
		check(r.keep === "restore-test keep", `restore ${n} file`, r.keep);
		check(r.hold === "hold: ok", `restore ${n} pattern`, r.hold);
		check(Math.abs(r.skew) < 3, `restore ${n} date`, `the guest is ${r.skew.toFixed(1)} s off the host`);
		check(r.session === "none", `restore ${n} session reset`, `sleep 6000 still runs as ${r.session}`);
		return r;
	} catch (e) {
		check(false, `restore ${n}`, (e as Error).message);
		return null;
	} finally {
		await vm.stop().catch(() => undefined);
	}
}

// Machine A: the free map and two restores.
try {
	const vm = await boot(await roDisks());
	await sh(vm, "tar xf /dev/kwblk1 -C /tmp && echo 'restore-test keep' > /tmp/keep.txt &&" +
		" dd if=/dev/random bs=32 count=1 2>/dev/null | od -An -tx1 | tr -d ' \\n' > /tmp/saved &&" +
		" daemon -p /tmp/hold.pid -o /tmp/hold.out /tmp/restoretest hold 64 &&" +
		" mkdir -p /tmp/t && mount -t tmpfs tmpfs /tmp/t");
	for (let i = 0; i < 60 && !(await sh(vm, "cat /tmp/hold.out")).includes("ready"); i++) await sleep(1000);
	const sizes: number[] = [];
	const snap = async (what: string, opts?: { stop?: boolean }): Promise<KernelSnapshot> => {
		const t0 = performance.now();
		const s = await within(vm.snapshot(opts), 60, `snapshot ${what}`);
		sizes.push(contentMiB(s));
		note(`snapshot ${what}: ${sizes.at(-1)} MiB of content, taken in ${Math.round(performance.now() - t0)} ms`);
		return s;
	};
	await snap("base");
	await sh(vm, "dd if=/dev/random of=/tmp/t/big bs=1m count=200 2>/dev/null", 600);
	await snap("with 200 MiB in tmpfs");
	await sh(vm, "rm /tmp/t/big");
	await snap("after rm");
	check(sizes[1]! - sizes[0]! >= 180, "200 MiB kept grows the snapshot", `${sizes[0]} -> ${sizes[1]} MiB`);
	check(Math.abs(sizes[2]! - sizes[0]!) < 20, "200 MiB removed does not", `${sizes[0]} -> ${sizes[2]} MiB`);
	// A kwtty session open at the snapshot: the restore resets it.
	void vm.exec("sh", ["-c", "sleep 6000"]).catch(() => undefined);
	await sleep(2000);
	const final = await snap("stop", { stop: true });
	await vm.stop().catch(() => undefined);
	await sleep(15_000);
	const r1 = await restoreOnce(final, 1);
	const r2 = await restoreOnce(final, 2);
	if (r1 && r2) {
		check(r1.random.length === 64 && r1.random !== r2.random, "/dev/random differs", `${r1.random} ${r2.random}`);
		check(r1.arandom.length === 32 && r1.arandom !== r2.arandom, "kern.arandom differs", `${r1.arandom} ${r2.arandom}`);
		check(r1.arc4.length === 32 && r1.arc4 !== r2.arc4, "arc4random differs", `${r1.arc4} ${r2.arc4}`);
		check(r1.saved.length === 64 && r1.saved === r2.saved, "the saved value is the same", `${r1.saved} ${r2.saved}`);
	}
} catch (e) {
	check(false, "machine A", (e as Error).message);
}

// Machine B: snapshots during dd to a data disk whose requests end later.
try {
	const vm = await boot([await openDisk(distro, { readOnly: true }), new LaterDisk(new FileDisk(data))]);
	await sh(vm, "daemon -p /tmp/dd.pid sh -c 'while :; do dd if=/dev/zero of=/data/ddtest bs=64k count=512 2>/dev/null; done'");
	await sleep(3000);
	let taken = 0;
	const why: string[] = [];
	for (let i = 0; i < 10; i++) {
		try {
			await within(vm.snapshot(), 60, "snapshot");
			taken++;
		} catch (e) {
			why.push((e as Error).message);
		}
		await sleep(300);
	}
	const io = await sh(vm, "kill $(cat /tmp/dd.pid); sleep 1; ls -l /data/ddtest | awk '{print $5}'; rm -f /data/ddtest");
	note(`during dd: ${taken} of 10 snapshots taken; ${why.join("; ") || "none refused"}; the file had ${io} bytes`);
	check(taken === 10, "snapshots during dd", why[0] ?? "");
	await vm.stop().catch(() => undefined);
} catch (e) {
	check(false, "machine B", (e as Error).message);
}

// Every mutable global of the module is set by kw_resume.
{
	const r = resumeGlobals(kernel);
	check(r.mutable.length > 0 && r.mutable.every((g) => r.set.includes(g)), "globals",
		`mutable ${JSON.stringify(r.mutable)}, kw_resume sets ${JSON.stringify(r.set)}${r.error ? ` (${r.error})` : ""}`);
}

note(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);

// The module's mutable globals (by name, where the name section has one)
// and those kw_resume's body sets, decoding the few instructions an entry
// stub uses.
function resumeGlobals(b: Uint8Array): { mutable: string[]; set: string[]; error?: string } {
	let p = 8;
	const leb = (): number => {
		let v = 0, s = 0, c;
		do {
			c = b[p++]!;
			v += (c & 0x7f) * 2 ** s;
			s += 7;
		} while (c & 0x80);
		return v;
	};
	const str = () => {
		const n = leb();
		const s = Buffer.from(b.subarray(p, p + n)).toString();
		p += n;
		return s;
	};
	let importedFuncs = 0, importedGlobals = 0, resume = -1, body = -1;
	const mutable: number[] = [];
	const names = new Map<number, string>();
	while (p < b.length) {
		const id = b[p++]!;
		const size = leb();
		const end = p + size;
		if (id === 2) {
			for (let n = leb(); n > 0; n--) {
				str();
				str();
				const kind = b[p++]!;
				if (kind === 0) {
					leb();
					importedFuncs++;
				} else if (kind === 3) {
					p++;
					if (b[p++]) mutable.push(importedGlobals);
					importedGlobals++;
				} else if (kind === 1) {
					p++;
					const f = leb();
					leb();
					if (f & 1) leb();
				} else if (kind === 2) {
					const f = leb();
					leb();
					if (f & 1) leb();
				} else p++, leb();
			}
		} else if (id === 6) {
			for (let n = leb(), i = 0; i < n; i++) {
				p++;
				if (b[p++]) mutable.push(importedGlobals + i);
				while (b[p] !== 0x0b) p++;
				p++;
			}
		} else if (id === 7) {
			for (let n = leb(); n > 0; n--) {
				const name = str();
				const kind = b[p++]!;
				const index = leb();
				if (kind === 0 && name === "kw_resume") resume = index;
			}
		} else if (id === 10 && resume >= importedFuncs) {
			for (let n = leb(), i = 0; i < n; i++) {
				const sz = leb();
				if (i === resume - importedFuncs) body = p;
				p += sz;
			}
		} else if (id === 0 && str() === "name") {
			while (p < end) {
				const sub = b[p++]!;
				const ssz = leb();
				const send = p + ssz;
				if (sub === 7) for (let n = leb(); n > 0; n--) {
					const i = leb();
					names.set(i, str());
				}
				p = send;
			}
		}
		p = end;
	}
	const name = (g: number) => names.get(g) ?? `global ${g}`;
	const set: number[] = [];
	if (body < 0) return { mutable: mutable.map(name), set: [], error: "no kw_resume" };
	p = body;
	for (let n = leb(); n > 0; n--) leb(), p++;
	for (let depth = 1; depth > 0;) {
		const op = b[p++]!;
		if (op === 0x0b) depth--;
		else if (op === 0x02 || op === 0x03 || op === 0x04) {
			depth++;
			if (b[p] === 0x40 || (b[p]! >= 0x7b && b[p]! <= 0x7f)) p++;
			else leb();
		} else if (op === 0x24) set.push(leb());
		else if ((op >= 0x0c && op <= 0x0d) || op === 0x10 || (op >= 0x20 && op <= 0x23)) leb();
		else if (op >= 0x28 && op <= 0x3e) leb(), leb();
		else if (op === 0x41 || op === 0x42) leb();
		else if (!(op <= 0x01 || op === 0x05 || op === 0x0f || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4)))
			return { mutable: mutable.map(name), set: set.map(name), error: `opcode 0x${op.toString(16)} in kw_resume` };
	}
	return { mutable: mutable.map(name), set: set.map(name) };
}
