// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-snapshot.sh: the snapshot contract of a
// kernel without parking (PLAN.md section 3.12, part 1).
//   - The fingerprint: each kernel carries a build_id custom section
//     (wasm-ld --build-id), Binaryen's lowering keeps it, two links differ
//     in it, and the host's fingerprint is its hex (a restore under
//     another build names this one's).
//   - kw_resume: a restore with the right fingerprint enters it, and it
//     stops the kernel (a trap in kw_resume) instead of running on.
//   - IRQ 8: vm.snapshot() of a running system rejects at once with
//     EOPNOTSUPP (Linux's 95, the host's errno space), and the machine
//     runs on.
//   - A kernel without a build id: snapshot() and a restore refuse it.
// Results are "snapshot-test: ..." lines, ending with PASS or FAIL.
//   node tests/snapshot-host.ts A.wasm A.wasm64 B.wasm DISTRO.uzip
// A.wasm is A.wasm64 lowered to 32-bit memory; B.wasm is another link.

import { readFileSync } from "node:fs";
import { createKernel, openDisk, type KernelSnapshot } from "../unkernel/js/node.ts";

const [a32, a64, b32, distro] = process.argv.slice(2);
if (!a32 || !a64 || !b32 || !distro) {
	process.stderr.write("usage: node tests/snapshot-host.ts A.wasm A.wasm64 B.wasm DISTRO.uzip\n");
	process.exit(2);
}

let failed = false;

function note(msg: string): void {
	process.stdout.write(`\nsnapshot-test: ${msg}\n`);
}

// A failed check: the test goes on, so that one run shows every failure.
function check(ok: boolean, what: string, why: string): void {
	if (ok) note(`${what} ok`);
	else {
		note(`FAIL: ${what}: ${why}`);
		failed = true;
	}
}

// `p` settled within `ms`: its value or error, or "timeout".
async function settle<T>(p: Promise<T>, ms: number): Promise<{ value?: T; error?: Error; timeout?: true }> {
	let t: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<{ timeout: true }>((r) => (t = setTimeout(() => r({ timeout: true }), ms)));
	try {
		return await Promise.race([p.then((value) => ({ value }), (error: Error) => ({ error })), timeout]);
	} finally {
		clearTimeout(t);
	}
}

function hex(b: ArrayBuffer | Uint8Array): string {
	return Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("hex");
}

// The build id as the tool conventions define the section: a vector of
// bytes (LEB128 length, then the bytes). "" without the section.
function buildId(bytes: Uint8Array): string {
	const secs = WebAssembly.Module.customSections(new WebAssembly.Module(bytes), "build_id");
	if (secs.length !== 1) return "";
	const b = new Uint8Array(secs[0]!);
	let n = 0, s = 0, p = 0, c;
	do {
		c = b[p++]!;
		n |= (c & 0x7f) << s;
		s += 7;
	} while (c & 0x80 && p < b.length);
	return n > 0 && p + n === b.length ? hex(b.subarray(p)) : "";
}

// The module without its build_id custom section, as if linked without
// --build-id.
function withoutBuildId(bytes: Uint8Array): Uint8Array {
	const leb = (p: number): [number, number] => {
		let v = 0, s = 0, c;
		do {
			c = bytes[p++]!;
			v += (c & 0x7f) * 2 ** s;
			s += 7;
		} while (c & 0x80);
		return [v, p];
	};
	const keep: Uint8Array[] = [bytes.subarray(0, 8)];
	for (let p = 8; p < bytes.length;) {
		const [size, body] = leb(p + 1);
		const end = body + size;
		let drop = false;
		if (bytes[p] === 0) {
			const [len, name] = leb(body);
			drop = Buffer.from(bytes.subarray(name, name + len)).toString() === "build_id";
		}
		if (!drop) keep.push(bytes.subarray(p, end));
		p = end;
	}
	return new Uint8Array(Buffer.concat(keep));
}

// A snapshot with nothing in it but a fingerprint: enough for a restore
// to reach the fingerprint check, and past it kw_resume.
function fakeSnapshot(fingerprint: string): KernelSnapshot {
	return {
		version: 1, fingerprint, cpus: 1, memory64: false,
		memory: new Uint8Array(256 << 20), monotonicMs: 0, consoleSize: 0,
		input: new Uint8Array(0), disks: [], devices: {},
	};
}

// createKernel's error, or "" if it booted (the instance is stopped).
async function restoreError(kernel: Uint8Array, s: KernelSnapshot): Promise<string> {
	const r = await settle(createKernel({ kernel, restore: s, vsock: false, onOutput: () => {} }), 60_000);
	if (r.value) {
		await r.value.stop().catch(() => undefined);
		return "";
	}
	return r.error?.message ?? "timeout";
}

const A = new Uint8Array(readFileSync(a32));
const B = new Uint8Array(readFileSync(b32));
const idA = buildId(A);
const idA64 = buildId(new Uint8Array(readFileSync(a64)));
const idB = buildId(B);

check(/^[0-9a-f]{40}$/.test(idA), "build id", `A.wasm has "${idA}", not a SHA-1`);
check(idA !== "" && idA === idA64, "lowering", `the wasm64 kernel has "${idA64}", the lowered one "${idA}"`);
check(idB !== "" && idB !== idA, "builds differ", `A and B both have "${idA}"`);

// A snapshot of another build is refused, and the error names this
// kernel's fingerprint: the host's, which must be the build id.
{
	const other = idB || "0".repeat(40);
	const err = await restoreError(A, fakeSnapshot(other));
	const m = /this one is "([^"]*)"/.exec(err);
	check(!!m && m[1] === idA && idA !== "", "fingerprint", m ? `the host's is "${m[1]}", the build id "${idA}"` : `restore: ${err || "accepted"}`);
}

// The right fingerprint: the restore enters kw_resume, which stops the
// kernel with a trap, since it has nothing to resume.
{
	const r = await settle(
		(async () => {
			const vm = await createKernel({ kernel: A, restore: fakeSnapshot(idA), vsock: false, onOutput: () => {} });
			const end = await settle(vm.exited, 30_000);
			if (end.timeout) await vm.stop().catch(() => undefined);
			const e = end.value?.error;
			const stack = e instanceof Error ? e.stack ?? "" : "";
			return end.value ? `${end.value.kind}: ${end.value.reason}${/\bkw_resume\b/.test(stack) ? " in kw_resume" : ""}` : "still running after 30 s";
		})(),
		60_000,
	);
	const what = r.value ?? r.error?.message ?? "timeout";
	check(/^trap: .* in kw_resume$/.test(what), "kw_resume", what);
}

// No build id (and no linux_banner): the fingerprint is empty, which
// would match any other such build. A restore and snapshot() refuse it.
{
	const bare = withoutBuildId(A);
	const err = await restoreError(bare, fakeSnapshot(""));
	check(/build id/.test(err), "restore without build id", err ? `restore: ${err}` : "the restore was accepted");
	const r = await settle(createKernel({ kernel: bare, initrd: null, memoryMiB: 256, onOutput: () => {} }), 60_000);
	if (!r.value) check(false, "snapshot without build id", `boot: ${r.error?.message ?? "timeout"}`);
	else {
		const s = await settle(r.value.snapshot(), 10_000);
		check(!!s.error && /build id/.test(s.error.message), "snapshot without build id",
			s.error ? s.error.message : s.timeout ? "no answer in 10 s" : "a snapshot was taken");
		await r.value.stop().catch(() => undefined);
	}
}

// A running system: snapshot() raises IRQ 8, which the kernel answers
// with EOPNOTSUPP at once, and the machine runs on. The host has no
// timeout of its own: a kernel that did not answer would leave snapshot()
// waiting (the 10 s here); the bound of 5 s is far above the few ms an
// answer takes.
{
	const decoder = new TextDecoder();
	let out = "";
	const vm = await createKernel({
		kernel: A,
		initrd: null,
		cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
		memoryMiB: 1024,
		disks: [await openDisk(distro, { readOnly: true })],
		vsock: true,
		onOutput: (b: Uint8Array) => {
			process.stdout.write(b);
			out += decoder.decode(b, { stream: true });
		},
	});
	const deadline = Date.now() + 300_000;
	while (!out.includes("root@") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
	if (!out.includes("root@")) check(false, "boot", "no shell prompt in 300 s");
	else {
		for (const n of [1, 2]) {
			const t0 = performance.now();
			const s = await settle(vm.snapshot(), 10_000);
			const ms = Math.round(performance.now() - t0);
			const why = s.error ? s.error.message : s.timeout ? "no answer in 10 s" : "a snapshot was taken";
			check(!!s.error && /errno 95\b/.test(s.error.message) && ms < 5000, `snapshot ${n} refused`, `${why} (${ms} ms)`);
			note(`snapshot ${n}: ${why} in ${ms} ms`);
		}
		const echo = await settle(vm.exec("echo", ["alive"]), 60_000);
		check(echo.value?.stdout === "alive\n", "runs on", JSON.stringify(echo.value ?? echo.error?.message ?? "timeout"));
	}
	await vm.stop().catch(() => undefined);
}

note(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
