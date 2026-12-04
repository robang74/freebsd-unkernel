// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-kwgpu.sh: kwgpu's render node (PLAN.md
// section 3.13, part G2) under unkernel's SDK, driven by tests/kwgputest
// (a tar on the second disk). Node has no WebGL2, so the device's 3D side
// (VirglGpuBackend) runs on a renderer core that keeps each resource's
// texels in memory and counts the contexts and resources it holds.
//   - kwgputest all passes: every ioctl and each refusal's errno;
//     kwgputest nobody: uid 65534 cannot open the node;
//   - a snapshot while kwgputest hold has a context and a resource is
//     refused and names virtio-gpu; after it exits the host holds no
//     resource and no context, dev.kwgpu.0.wired is 0 and a snapshot is
//     accepted;
//   - with kwgputest idle holding the node open (no context) a snapshot is
//     accepted; restored on a host without the 3D side the device is gone:
//     the open file's commands and a new open fail with ENXIO, and a later
//     snapshot is taken.
// Results are "kwgpu-test: ..." lines, ending with PASS or FAIL.
//   node tests/kwgpu-host.ts KERNEL.wasm DISTRO.uzip KWGPUTEST.tar

import { createKernel, openDisk, type KernelSnapshot } from "../unkernel/js/node.ts";
import { GpuRenderer, VirglGpuBackend, inlineGpuLink, VIRGL_CAPSETS, type GpuRendererCore } from "../unkernel/js/core/gl-gpu.ts";

const [kernelPath, distro, tar] = process.argv.slice(2);
if (!kernelPath || !distro || !tar) {
	process.stderr.write("usage: node tests/kwgpu-host.ts KERNEL.wasm DISTRO.uzip KWGPUTEST.tar\n");
	process.exit(2);
}

let failed = false;

function note(msg: string): void {
	process.stdout.write(`\nkwgpu-test: ${msg}\n`);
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

// virtio-gpu command types the core sees.
const CTX_CREATE = 0x200, CTX_DESTROY = 0x201, CREATE_3D = 0x204, UNREF = 0x102;
const TO_HOST = 0x205, FROM_HOST = 0x206;

// A renderer core with no GL: textures are byte arrays of width x height
// x 4 (the format table says four bytes a texel for every format).
function texelCore() {
	const contexts = new Set<number>();
	const textures = new Map<number, { w: number; h: number; bytes: Uint8Array }>();
	let loads = 0;
	// One scratch area, as the module's heap buffer is: a readback is read
	// from the buffer(n) after the command filled the one it was given.
	let scratch = new Uint8Array(0);
	const gpu = {
		buffer: (n: number) => (scratch.length < n && (scratch = new Uint8Array(n)), scratch.subarray(0, n)),
		command(c: Uint8Array, data?: Uint8Array): number {
			const dv = new DataView(c.buffer, c.byteOffset, c.byteLength);
			const type = dv.getUint32(0, true);
			const u = (o: number) => dv.getUint32(o, true);
			switch (type) {
			case CTX_CREATE: contexts.add(u(16)); break;
			case CTX_DESTROY: contexts.delete(u(16)); break;
			case CREATE_3D: textures.set(u(24), { w: u(40), h: Math.max(u(44), 1), bytes: new Uint8Array(u(40) * Math.max(u(44), 1) * 4) }); break;
			case UNREF: textures.delete(u(24)); break;
			case TO_HOST:
			case FROM_HOST: {
				const t = textures.get(u(56));
				if (!t || !data) return 0x1203; // ERR_INVALID_RESOURCE_ID
				const [x, y, w, h] = [u(24), u(28), u(36), u(40)];
				for (let r = 0; r < h; r++) {
					const at = ((y + r) * t.w + x) * 4, n = w * 4;
					if (type === TO_HOST) t.bytes.set(data.subarray(r * n, (r + 1) * n), at);
					else data.set(t.bytes.subarray(at, at + n), r * n);
				}
				break;
			}
			}
			return 0;
		},
		capset: (id: number) => {
			const c = VIRGL_CAPSETS.find((x) => x.id === id)!;
			return { version: c.version, data: new Uint8Array(c.size).fill(id) };
		},
		format: () => 0x40101,
		fence: () => 1,
		fencesDone: () => 1,
		info: () => null,
		present: () => 0,
		read: () => null,
	};
	const core = { gpu, gl: { canvas: new EventTarget(), isContextLost: () => false } } as unknown as GpuRendererCore;
	const renderer = new GpuRenderer(async () => (loads++, core));
	const backend = new VirglGpuBackend(inlineGpuLink(renderer), (m) => note(`host: ${m}`));
	return { backend, contexts, textures, loads: () => loads };
}

type VM = Awaited<ReturnType<typeof createKernel>>;

interface Machine { vm: VM; out: () => string; type: (s: string) => void }

async function boot(gl: boolean, backend: VirglGpuBackend | undefined, restore?: KernelSnapshot): Promise<Machine> {
	let out = "";
	const decoder = new TextDecoder();
	const vm = await createKernel({
		kernel: kernelPath!, initrd: null, memoryMiB: 1024, vsock: true, restore,
		disks: [await openDisk(distro!, { readOnly: true }), await openDisk(tar!, { readOnly: true })],
		cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
		gpu: true,
		display: restore?.devices?.display !== undefined ? true : undefined,
		gpuBackend: gl ? backend : undefined,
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
	return { vm, out: () => out, type: (s: string) => vm.write(new TextEncoder().encode(s)) };
}

async function sh(vm: VM, cmd: string, s = 120): Promise<string> {
	const r = await within(vm.exec("sh", ["-c", cmd]), s, cmd);
	return String(r.stdout).trim();
}

// Wait until the guest file has the line.
async function waitFile(vm: VM, file: string, line: RegExp, s = 60): Promise<string> {
	const deadline = Date.now() + s * 1000;
	let text = "";
	while (Date.now() < deadline) {
		text = await sh(vm, `cat ${file} 2>/dev/null; true`);
		if (line.test(text)) return text;
		await sleep(500);
	}
	throw new Error(`${file}: no ${line.source} in ${s} s: ${text.slice(-300)}`);
}

function guestResult(what: string, text: string): void {
	for (const l of text.split("\n").filter((l) => l.startsWith("kwgputest: FAIL ")))
		note(`guest ${l}`);
	check(/^kwgputest: PASS$/m.test(text), what, text.split("\n").filter((l) => l.includes("FAIL")).join("; ").slice(0, 400));
}

const snapErr = (vm: VM) => within(vm.snapshot(), 120, "snapshot").then(() => "", (e: Error) => e.message);

async function main(): Promise<void> {
	const host = texelCore();
	const m = await boot(true, host.backend);
	let idleSnap: KernelSnapshot | undefined;
	try {
		check(m.out().includes("kwgpu0: <VirtIO GPU> on kwvirtio0"), "kwgpu0 attached", "not in the boot log");
		check((await sh(m.vm, "tar xf /dev/kwblk1 -C /tmp && echo untar-ok")) === "untar-ok", "kwgputest unpacked", "tar failed");
		const node = await sh(m.vm, "ls -lL /dev/dri/renderD128 2>&1");
		check(/^crw-rw----\s+\d+\s+root\s+video\b/.test(node), "the node is root:video 0660", node);
		check(host.loads() === 0, "the renderer is not loaded before a program asks", `${host.loads()} loads`);

		guestResult("kwgputest all", await sh(m.vm, "/tmp/kwgputest all 2>&1", 300));
		guestResult("kwgputest nobody", await sh(m.vm, "/tmp/kwgputest nobody 2>&1"));
		check(host.loads() === 1, "the renderer was loaded once", `${host.loads()} loads`);
		check(host.textures.size === 0 && host.contexts.size === 0, "after the last close the host has no resource and no context",
			`${host.textures.size} resources, ${host.contexts.size} contexts`);

		m.type("/tmp/kwgputest hold > /tmp/hold.out 2>&1 &\n");
		await waitFile(m.vm, "/tmp/hold.out", /kwgputest: holding/);
		check(host.textures.size === 1 && host.contexts.size === 1, "hold: the host has its resource and context",
			`${host.textures.size} resources, ${host.contexts.size} contexts`);
		const refusal = await snapErr(m.vm);
		check(/virtio-gpu/.test(refusal), "a snapshot while a context is held is refused and names virtio-gpu", refusal || "accepted");
		await sh(m.vm, "touch /tmp/hold.go");
		guestResult("kwgputest hold", await waitFile(m.vm, "/tmp/hold.out", /^kwgputest: (PASS|FAIL)$/m));
		check(host.textures.size === 0 && host.contexts.size === 0 && host.backend.blocker() === "",
			"after hold exits the host has no resource and no context",
			`${host.textures.size} resources, ${host.contexts.size} contexts, blocker "${host.backend.blocker()}"`);
		const w = await sh(m.vm, "sysctl -n dev.kwgpu.0.wired dev.kwgpu.0.buffers dev.kwgpu.0.files");
		check(w.split(/\s+/).join(" ") === "0 0 0", "the wired total, buffers and files are 0", w);
		const after = await snapErr(m.vm);
		check(after === "", "a snapshot after the last close is accepted", after);

		m.type("/tmp/kwgputest idle > /tmp/idle.out 2>&1 &\n");
		await waitFile(m.vm, "/tmp/idle.out", /kwgputest: idle/);
		idleSnap = await within(m.vm.snapshot(), 120, "snapshot");
		note("a snapshot with the node open and no context is accepted ok");
	} catch (e) {
		check(false, "gl", (e as Error).message);
	} finally {
		await m.vm.stop().catch(() => undefined);
	}
	if (!idleSnap) return;

	// The same machine restored on a host without the 3D side.
	let r: Machine | undefined;
	try {
		r = await boot(false, undefined, idleSnap);
		const deadline = Date.now() + 30_000;
		while (!/kwgpu0: the device is gone/.test(r.out()) && Date.now() < deadline) await sleep(200);
		check(/kwgpu0: the device is gone/.test(r.out()), "restored without gl: the device is gone", "not in the log");
		await sh(r.vm, "touch /tmp/idle.go");
		guestResult("kwgputest idle after the restore", await waitFile(r.vm, "/tmp/idle.out", /^kwgputest: (PASS|FAIL)$/m));
		const later = await snapErr(r.vm);
		check(later === "", "a later snapshot is not blocked", later);
	} catch (e) {
		check(false, "restored without gl", (e as Error).message);
	} finally {
		await r?.vm.stop().catch(() => undefined);
	}
}

try {
	await main();
} catch (e) {
	check(false, "run", (e as Error).message);
}
note(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
