// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-kwvirtio.sh: the kwvirtio transport and
// kwgpu's attach (PLAN.md section 3.13, part G1), under unkernel's SDK.
//   - gl: the host offers virtio-gpu with its 3D side (VirglGpuBackend).
//     Node has no WebGL2, so the backend's renderer is one whose loader
//     only counts its calls: the guest's attach must never load it. The
//     boot log names kwgpu0 on kwvirtio0, VERSION_1 and VIRGL negotiated,
//     num_capsets 2 and both capsets' info; a snapshot is taken, and the
//     restored kernel reads the config again. The same snapshot restored
//     without the 3D side, and without the device, finds the device gone:
//     kwvirtio and kwgpu say so once, the machine runs, and a later
//     snapshot is not blocked by the device.
//   - nogl: the device without its 3D side: VIRGL is not offered and
//     kwgpu does not attach.
//   - nogpu: no device: there is no kwvirtio0.
// Results are "kwvirtio-test: ..." lines, ending with PASS or FAIL.
//   node tests/kwvirtio-host.ts KERNEL.wasm DISTRO.uzip [CASE...]

import { createKernel, openDisk, type KernelSnapshot } from "../unkernel/js/node.ts";
import { GpuRenderer, VirglGpuBackend, inlineGpuLink } from "../unkernel/js/core/gl-gpu.ts";

const [kernelPath, distro, ...only] = process.argv.slice(2);
if (!kernelPath || !distro) {
	process.stderr.write("usage: node tests/kwvirtio-host.ts KERNEL.wasm DISTRO.uzip [gl|nogl|nogpu...]\n");
	process.exit(2);
}
const cases = only.length ? only : ["gl", "nogl", "nogpu"];

let failed = false;

function note(msg: string): void {
	process.stdout.write(`\nkwvirtio-test: ${msg}\n`);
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

// Calls of the renderer's loader, over all machines of the run.
let rendererLoads = 0;

function virglBackend(): VirglGpuBackend {
	const renderer = new GpuRenderer(() => {
		rendererLoads++;
		return Promise.reject(new Error("kwvirtio-test: no renderer"));
	});
	return new VirglGpuBackend(inlineGpuLink(renderer), (m) => note(`host: ${m}`));
}

type VM = Awaited<ReturnType<typeof createKernel>>;

interface Machine { vm: VM; out: () => string }

async function boot(gpu: "gl" | "nogl" | "nogpu", restore?: KernelSnapshot): Promise<Machine> {
	let out = "";
	const decoder = new TextDecoder();
	const vm = await createKernel({
		kernel: kernelPath!, initrd: null, memoryMiB: 1024, vsock: true, restore,
		disks: [await openDisk(distro!, { readOnly: true })],
		cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
		gpu: gpu !== "nogpu",
		// The gpu machine has a display (the device's scanout); a restore
		// of its snapshot needs one too.
		display: restore?.devices?.display !== undefined ? true : undefined,
		gpuBackend: gpu === "gl" ? virglBackend() : undefined,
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
	return { vm, out: () => out };
}

async function sh(vm: VM, cmd: string, s = 60): Promise<string> {
	const r = await within(vm.exec("sh", ["-c", cmd]), s, cmd);
	return String(r.stdout).trim();
}

// The boot log has every line of `want` and none of `not`.
function lines(log: string, what: string, want: RegExp[], not: RegExp[] = []): void {
	for (const re of want) check(re.test(log), `${what}: ${re.source}`, "missing from the boot log");
	for (const re of not) check(!re.test(log), `${what}: no ${re.source}`, `in the boot log: ${log.match(re)?.[0]}`);
}

async function caseGl(): Promise<void> {
	const m = await boot("gl");
	let snap: KernelSnapshot | undefined;
	try {
		lines(m.out(), "gl", [
			/kwvirtio0: <Host virtio device> on nexus0/,
			/kwvirtio0: negotiated features: 0x100000001 <Version1,VIRGL>/,
			/kwgpu0: <VirtIO GPU> on kwvirtio0/,
			/kwgpu0: num_capsets 2\b/,
			/kwgpu0: capset 1 \(version 1, 308 bytes\)/,
			/kwgpu0: capset 2 \(version 2, 1408 bytes\)/,
		]);
		check(rendererLoads === 0, "gl: the renderer was not loaded", `${rendererLoads} loads`);
		snap = await within(m.vm.snapshot(), 120, "snapshot");
		note(`snapshot taken: ${snap.memory.byteLength >> 20} MiB`);
	} catch (e) {
		check(false, "gl: snapshot", (e as Error).message);
	} finally {
		await m.vm.stop().catch(() => undefined);
	}
	if (!snap) return;
	let r: Machine | undefined;
	try {
		r = await boot("gl", snap);
		const echo = await sh(r.vm, "echo alive");
		check(echo === "alive", "gl: the restored machine runs", echo);
		const deadline = Date.now() + 30_000;
		while (!/kwgpu0: restored: num_capsets 2\b/.test(r.out()) && Date.now() < deadline) await sleep(200);
		lines(r.out(), "gl restored", [/kwgpu0: restored: num_capsets 2\b/],
			[/gone after the restore|the device is gone/]);
		check(rendererLoads === 0, "gl restored: the renderer was not loaded", `${rendererLoads} loads`);
	} catch (e) {
		check(false, "gl: restore", (e as Error).message);
	} finally {
		await r?.vm.stop().catch(() => undefined);
	}
	await restoreGone("nogl", snap);
	// The host refuses a gpu snapshot on a machine without the device
	// (snapshotDeviceMismatch); drop the entry, as a host that let such a
	// restore go on would, to see what the kernel does.
	await restoreGone("nogpu", { ...snap, devices: { ...snap.devices, gpu: undefined } });
}

// The gl snapshot restored on a host whose device lacks VIRGL or is absent.
async function restoreGone(gpu: "nogl" | "nogpu", snap: KernelSnapshot): Promise<void> {
	const what = `gl restored under ${gpu}`;
	let r: Machine | undefined;
	try {
		r = await boot(gpu, snap);
		const echo = await sh(r.vm, "echo alive");
		check(echo === "alive", `${what}: the machine runs`, echo);
		const deadline = Date.now() + 30_000;
		while (!/kwgpu0: the device is gone/.test(r.out()) && Date.now() < deadline) await sleep(200);
		lines(r.out(), what, [/kwvirtio0: gone after the restore: /, /kwgpu0: the device is gone/],
			[/kwgpu0: restored: num_capsets/]);
		let later: KernelSnapshot | undefined;
		const again = await within(r.vm.snapshot(), 120, "snapshot").then((s) => ((later = s), ""), (e: Error) => e.message);
		check(again === "", `${what}: a later snapshot is taken`, again);
		const echo2 = await sh(r.vm, "echo alive");
		check(echo2 === "alive", `${what}: the machine runs after it`, echo2);
		const n = r.out().match(/kwvirtio0: gone after the restore|kwgpu0: the device is gone/g)?.length ?? 0;
		check(n === 2, `${what}: the device is reported gone once`, `${n} reports`);
		await r.vm.stop().catch(() => undefined);
		r = undefined;
		// The device stays gone, unreported, on a host that has it again.
		if (gpu === "nogl" && later) {
			r = await boot("gl", later);
			const echo3 = await sh(r.vm, "echo alive");
			check(echo3 === "alive", `${what}, then under gl: the machine runs`, echo3);
			await sleep(2000);
			lines(r.out(), `${what}, then under gl`, [],
				[/gone after the restore|the device is gone/, /kwgpu0: restored: num_capsets/]);
		}
	} catch (e) {
		check(false, what, (e as Error).message);
	} finally {
		await r?.vm.stop().catch(() => undefined);
	}
	check(rendererLoads === 0, `${what}: the renderer was not loaded`, `${rendererLoads} loads`);
}

async function caseNoGl(): Promise<void> {
	const m = await boot("nogl");
	try {
		lines(m.out(), "nogl", [
			/kwvirtio0: host features: 0x100000002 <Version1,EDID>/,
			/kwgpu0: the host offers no VIRGL/,
		], [/VIRGL>/, /kwgpu0: num_capsets/, /kwgpu0: capset/]);
	} finally {
		await m.vm.stop().catch(() => undefined);
	}
}

async function caseNoGpu(): Promise<void> {
	const m = await boot("nogpu");
	try {
		lines(m.out(), "nogpu", [/root@/], [/kwvirtio\d/, /kwgpu\d/]);
	} finally {
		await m.vm.stop().catch(() => undefined);
	}
}

const run: Record<string, () => Promise<void>> = { gl: caseGl, nogl: caseNoGl, nogpu: caseNoGpu };
for (const c of cases) {
	note(`case ${c}`);
	try {
		await run[c]!();
	} catch (e) {
		check(false, c, (e as Error).message);
	}
}
note(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
