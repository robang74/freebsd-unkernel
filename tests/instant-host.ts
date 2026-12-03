// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The Node half of scripts/test-instant.sh: restore the instant-boot
// artifact that scripts/mkinstant.ts made (DIR/instant.json) twice, each on
// a new copy of its data disk template, as the page does (adoptDisks), and
// compare what the two machines must not share (PLAN.md section 3.12,
// part 7). The artifact was made with instanttest in /tmp and its `rand`
// server running (/tmp/rand.pid), and restoretest in /tmp. In each restore, after
// /usr/libexec/kwfirstrun: kern.hostuuid, kern.hostid, /etc/hostid,
// kern.arandom, the TCP ISNs of two 4-tuples (instanttest isn), and a draw
// of the server's libc arc4random, and that kwfirstrun removed the
// template's marker (/var/db/kwfirstrun.pending). A plain restore (no
// adoptDisks) of the copy is refused. A third restore finds the marker and
// stops before kwfirstrun (the tab closed); the cold boot of that copy then
// has its own hostuuid and hostid, and no marker. Results are
// "instant-test: ..." lines, ending with PASS or FAIL.
//   node tests/instant-host.ts KERNEL.wasm ROOT.uzip DIR

import { readFileSync, rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import {
	createImageFromKwsparse, createKernel, decodeSnapshot, directBackend, NetStack, openDisk,
} from "../unkernel/js/node.ts";
import { GpuRenderer, inlineGpuLink, VirglGpuBackend } from "../unkernel/js/core/gl-gpu.ts";

const [kpath, root, dir] = process.argv.slice(2);
if (!kpath || !root || !dir) {
	process.stderr.write("usage: node tests/instant-host.ts KERNEL.wasm ROOT.uzip DIR\n");
	process.exit(2);
}
const kernel = new Uint8Array(readFileSync(kpath));
const man = JSON.parse(readFileSync(`${dir}/instant.json`, "utf8"));
// The snapshot's devices, which each restore must be given.
const snap0 = decodeSnapshot(gunzipSync(readFileSync(`${dir}/${man.snapshot.file}`)));
let failed = false;
// The artifact's machine: with GPU acceleration, kwgpu with the 3D side,
// whose renderer nothing here uses (scripts/mkinstant.ts).
const gpu = () => man.gpu === true ? {
	gpu: true,
	gpuBackend: new VirglGpuBackend(inlineGpuLink(new GpuRenderer(() => Promise.reject(new Error("no GL renderer under Node"))))),
} : {};
// With the sound card (kwsnd's host audio) as the snapshot had it.
const sound = () => ({ sound: snap0.devices?.sound !== undefined });
const note = (msg: string) => process.stdout.write(`\ninstant-test: ${msg}\n`);
function check(ok: boolean, what: string, why: string): void {
	if (ok) note(`${what} ok`);
	else {
		note(`FAIL: ${what}: ${why}`);
		failed = true;
	}
}

type Seen = {
	hostuuid: string; hostid: string; file: string; arandom: string; isn: number[]; draw: string; marker: string;
};
const MARKER = "/var/db/kwfirstrun.pending";
const shell = (vm: Awaited<ReturnType<typeof createKernel>>) => async (cmd: string) => {
	const r = await vm.exec("sh", ["-c", cmd]);
	if (r.exitCode !== 0) throw new Error(`${cmd}: exit ${r.exitCode}: ${String(r.stderr).trim()}`);
	return String(r.stdout).trim();
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const newCopy = async (n: number) => {
	const data = `${dir}/copy-${n}.img`;
	rmSync(data, { force: true });
	rmSync(`${data}.kwsnap`, { force: true });
	await createImageFromKwsparse(data, readFileSync(`${dir}/${man.template.file}`));
	return data;
};
const dropCopy = (data: string) => {
	rmSync(data, { force: true });
	rmSync(`${data}.kwsnap`, { force: true });
};

async function restore(n: number, adopt: boolean): Promise<Seen | string> {
	const t0 = performance.now();
	const snap = decodeSnapshot(gunzipSync(readFileSync(`${dir}/${man.snapshot.file}`)));
	const data = await newCopy(n);
	let vm;
	try {
		vm = await createKernel({
			kernel, initrd: null, memoryMiB: man.memoryMiB, vsock: true, ...gpu(), ...sound(),
			disks: [await openDisk(root, { readOnly: true }), await openDisk(data)],
			net: new NetStack({ backend: directBackend() }),
			restore: snap, adoptDisks: adopt,
			onOutput: (b: Uint8Array) => process.stdout.write(b),
		});
	} catch (e) {
		dropCopy(data);
		return (e as Error).message;
	}
	const sh = shell(vm);
	try {
		// A failure is recorded and the comparisons go on, so that one run shows them all.
		await sh("/usr/libexec/kwfirstrun").then(
			() => note(`restore ${n}: kwfirstrun done ${((performance.now() - t0) / 1000).toFixed(2)} s after the restore began`),
			(e: Error) => check(false, `restore ${n}: kwfirstrun`, e.message));
		const seen: Seen = {
			hostuuid: await sh("sysctl -n kern.hostuuid"),
			hostid: await sh("sysctl -n kern.hostid"),
			file: await sh("cat /etc/hostid"),
			arandom: await sh("/tmp/restoretest arandom"),
			isn: [Number((await sh("/tmp/instanttest isn 40000")).replace(/^isn /, "")),
				Number((await sh("/tmp/instanttest isn 40010")).replace(/^isn /, ""))],
			draw: await sh("rm -f /tmp/rand.out; kill -USR1 $(cat /tmp/rand.pid); " +
				"for i in 1 2 3 4 5 6 7 8 9 10; do [ -s /tmp/rand.out ] && break; sleep 0.2; done; cat /tmp/rand.out"),
			marker: await sh(`[ -e ${MARKER} ] && echo present || echo gone`),
		};
		// The data disk is the template's file system, and takes writes.
		note(`restore ${n}: data disk ${await sh("echo instant > /var/tmp/instant && sync && cat /var/tmp/instant")}`);
		note(`restore ${n}: ${JSON.stringify(seen)}`);
		return seen;
	} finally {
		await vm.stop().catch(() => undefined);
		dropCopy(data);
	}
}

// A restore that never ran kwfirstrun (the tab closed, or the restore
// failed after the page made the disk): the next load boots that disk
// cold, and rc must give it its own identity there.
async function interrupted(): Promise<void> {
	const data = await newCopy(3);
	try {
		let vm = await createKernel({
			kernel, initrd: null, memoryMiB: man.memoryMiB, vsock: true, ...gpu(), ...sound(),
			disks: [await openDisk(root, { readOnly: true }), await openDisk(data)],
			net: new NetStack({ backend: directBackend() }),
			restore: decodeSnapshot(gunzipSync(readFileSync(`${dir}/${man.snapshot.file}`))), adoptDisks: true,
			onOutput: (b: Uint8Array) => process.stdout.write(b),
		});
		let sh = shell(vm);
		let shared;
		try {
			shared = { hostuuid: await sh("sysctl -n kern.hostuuid"), hostid: await sh("sysctl -n kern.hostid") };
			check(await sh(`[ -e ${MARKER} ] && echo present || echo gone`) === "present", "template marker",
				`no ${MARKER} on the template`);
		} finally {
			await vm.stop().catch(() => undefined);
		}

		let out = "";
		const decoder = new TextDecoder();
		vm = await createKernel({
			kernel, initrd: null, memoryMiB: man.memoryMiB, vsock: true, ...gpu(), ...sound(),
			disks: [await openDisk(root, { readOnly: true }), await openDisk(data)],
			net: new NetStack({ backend: directBackend() }),
			cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
			onOutput: (b: Uint8Array) => {
				process.stdout.write(b);
				out += decoder.decode(b, { stream: true });
			},
		});
		sh = shell(vm);
		try {
			for (let i = 0; i < 1500 && !out.includes("root@"); i++) await sleep(200);
			if (!out.includes("root@")) throw new Error("cold boot: no shell prompt in 300 s");
			const cold = {
				hostuuid: await sh("sysctl -n kern.hostuuid"), hostid: await sh("sysctl -n kern.hostid"),
				file: await sh("cat /etc/hostid"), marker: await sh(`[ -e ${MARKER} ] && echo present || echo gone`),
			};
			note(`interrupted: restored ${JSON.stringify(shared)}, then cold ${JSON.stringify(cold)}`);
			check(cold.hostuuid !== shared.hostuuid && cold.file === cold.hostuuid,
				"cold boot after an interrupted restore: new hostuuid", `${cold.hostuuid} ${cold.file}`);
			check(cold.hostid !== shared.hostid, "cold boot after an interrupted restore: new hostid", cold.hostid);
			check(cold.marker === "gone", "cold boot after an interrupted restore: marker removed", MARKER);
		} finally {
			await vm.stop().catch(() => undefined);
		}
	} finally {
		dropCopy(data);
	}
}

try {
	const plain = await restore(0, false);
	check(typeof plain === "string" && /snapshot: disk wd/.test(plain), "plain restore refused",
		`not refused: ${JSON.stringify(plain)}`);
	const a = await restore(1, true);
	const b = await restore(2, true);
	if (typeof a === "string" || typeof b === "string") throw new Error(`adopted restore refused: ${a} ${b}`);
	check(a.hostuuid !== b.hostuuid, "hostuuid differs", a.hostuuid);
	check(a.hostid !== b.hostid, "hostid differs", a.hostid);
	check(a.file === a.hostuuid && b.file === b.hostuuid, "/etc/hostid saved", `${a.file} ${b.file}`);
	check(a.arandom.length === 32 && a.arandom !== b.arandom, "kern.arandom differs", a.arandom);
	// Two 4-tuples' ISNs: with the snapshot's secret each pair differs only
	// by the ISN clock (1 MiB/s from the same uptime, and a few KiB a
	// connection), with new secrets by anything. Two pairs make a false
	// failure (both within 4 MiB by chance) about 2^-18 likely; with the
	// same secret the restores measured 69168 apart.
	const d = a.isn.map((x, i) => Math.abs((x - b.isn[i]!) | 0));
	check(d.some((x) => x > 1 << 22), "TCP ISN secret differs", `ISNs ${a.isn} and ${b.isn} are ${d} apart`);
	check(/^[0-9a-f]{8}$/.test(a.draw) && a.draw !== b.draw, "libc arc4random differs", `${a.draw} ${b.draw}`);
	check(a.marker === "gone" && b.marker === "gone", "kwfirstrun removed the marker", `${a.marker} ${b.marker}`);
	await interrupted();
} catch (e) {
	note(`FAIL: ${(e as Error).message}`);
	failed = true;
}
note(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
