// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The instant-boot artifact (PLAN.md section 3.12, part 7): boot the page's
// default machine under Node (1 GiB, network, vsock, GPU acceleration, sound, the
// root image and a blank data disk of the page's size), wait for the shell
// prompt, check that nothing first-boot-generated that must stay private
// is on it, and save the machine. OUTDIR gets
//   instant-<hash>.snap.gz       the encoded snapshot, gzip
//   instant-<hash>.kwsparse.gz   the data disk at the snapshot (a kwsparse
//                                template, gzip)
//   instant.json                 what the page needs: those names with
//                                their SHA-256, the kernel's and the root
//                                image's SHA-256 they belong to, the
//                                machine's settings, the console's screen
// <hash> is the first 16 hex digits of the file's SHA-256.
//   node scripts/mkinstant.ts KERNEL.wasm ROOT.uzip OUTDIR [--put GUEST=HOST]... [--before CMD]...
// --put copies a host file into the guest (mode 755) and --before runs a
// command in it, both before the check: hooks for scripts/test-instant.sh.
// Exits 1, writing nothing, if the check fails.
//
// GPU acceleration is kwgpu with the 3D side (VIRTIO_GPU_F_VIRGL), which
// the device offers only with a backend. Node has no WebGL2, so the backend
// here has a renderer that cannot load: the page's renderer loads on the
// guest's first GL use, so a boot to the prompt never asks for one, and the
// page restores the snapshot with its own. A boot that does ask fails the
// check: the page would then fetch the renderer at every instant start.

import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createKernel, directBackend, encodeKwsparse, encodeSnapshot, NetStack, openDisk } from "../unkernel/js/node.ts";
import { GpuRenderer, inlineGpuLink, VirglGpuBackend } from "../unkernel/js/core/gl-gpu.ts";

// The page's machine (web/src/main.ts): memory, data disk size, block size.
const MEMORY_MIB = 1024;
const DATA_DISK_SIZE = 8 * 1024 * 1024 * 1024;
const BLOCK = 4096;
// The console's screen the page shows: its last bytes, from a line start.
const SCREEN = 16384;
// What a deploy's first boot may have made that every visitor would share
// and that must stay private (rc.d/sshd's keys, rc.d/random's and
// save-entropy's seed files). kwfirstrun replaces the hostid: the page runs
// it after the restore, and the template's marker makes rc.d/kwfirstrun run
// it on a cold boot of a copy whose run did not finish.
const PRIVATE = "/etc/ssh/ssh_host_* /var/db/entropy/* /entropy /boot/entropy /var/db/entropy-file";

const args = process.argv.slice(2);
const [kpath, root, out] = args;
const puts: Array<[string, string]> = [];
const before: string[] = [];
let usage = !kpath || !root || !out;
for (let i = 3; i < args.length; i += 2) {
	const v = args[i + 1];
	if (args[i] === "--put" && v?.includes("=")) puts.push(v.split("=", 2) as [string, string]);
	else if (args[i] === "--before" && v) before.push(v);
	else usage = true;
}
if (usage || !kpath || !root || !out) {
	process.stderr.write("usage: node scripts/mkinstant.ts KERNEL.wasm ROOT.uzip OUTDIR [--put GUEST=HOST]... [--before CMD]...\n");
	process.exit(2);
}

const say = (msg: string) => process.stdout.write(`\nmkinstant: ${msg}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const kernel = new Uint8Array(readFileSync(kpath));

mkdirSync(out, { recursive: true });
const data = `${out}/data.img`;
rmSync(data, { force: true });
rmSync(`${data}.kwsnap`, { force: true });
const fd = openSync(data, "w");
ftruncateSync(fd, DATA_DISK_SIZE);
closeSync(fd);

let console_ = "";
const decoder = new TextDecoder();
let rendererAsked = false;
const gpuBackend = new VirglGpuBackend(inlineGpuLink(new GpuRenderer(() => {
	rendererAsked = true;
	return Promise.reject(new Error("mkinstant: no GL renderer under Node"));
})), (m) => say(`gpu: ${m}`));
const vm = await createKernel({
	kernel, initrd: null, memoryMiB: MEMORY_MIB, vsock: true, gpu: true, gpuBackend,
	// The page plays the guest's sound (kwsnd); here it goes nowhere.
	sound: true,
	disks: [await openDisk(root, { readOnly: true }), await openDisk(data)],
	net: new NetStack({ backend: directBackend() }),
	cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
	onOutput: (b: Uint8Array) => {
		process.stdout.write(b);
		console_ += decoder.decode(b, { stream: true });
	},
});
const t0 = performance.now();
try {
	for (let i = 0; i < 1500 && !console_.includes("root@"); i++) await sleep(200);
	if (!console_.includes("root@")) throw new Error("no shell prompt in 300 s");
	const sh = async (cmd: string, input?: Uint8Array) => {
		const r = await vm.exec("sh", ["-c", cmd], input ? { input } : {});
		if (r.exitCode !== 0) throw new Error(`${cmd}: exit ${r.exitCode}: ${String(r.stderr).trim()}`);
		return String(r.stdout).trim();
	};
	for (let i = 0; i < 60 && !(await sh("ifconfig | grep 'inet 10.0.2.15' || true")); i++) await sleep(1000);
	say(`prompt in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
	for (const [g, h] of puts)
		await sh(`cat > '${g}' && chmod 755 '${g}'`, new Uint8Array(readFileSync(h)));
	for (const c of before)
		await sh(c);
	const found = await sh(`for f in ${PRIVATE}; do [ -e "$f" ] && echo "$f"; done; true`);
	if (found) {
		say(`FAIL: the machine holds what must not be shared: ${found.split("\n").join(" ")}`);
		process.exitCode = 1;
	}
	if (!(await sh("ls /dev/dri/renderD128 2>/dev/null || true"))) {
		say("FAIL: no kwgpu render node: the machine has no GPU acceleration");
		process.exitCode = 1;
	}
	// Every copy of the template is a new machine until kwfirstrun has
	// given it its own identity and removed this (rc.d/kwfirstrun runs it
	// on a cold boot that finds it).
	await sh("touch /var/db/kwfirstrun.pending && fsync /var/db/kwfirstrun.pending /var/db");
} catch (e) {
	say(`FAIL: ${(e as Error).message}`);
	process.exitCode = 1;
}
if (process.exitCode) {
	await vm.stop({ reason: "mkinstant: check failed" }).catch(() => undefined);
	rmSync(data, { force: true });
	rmSync(`${data}.kwsnap`, { force: true });
	process.exit(1);
}

const snap = await vm.snapshot({ stop: true, dropCaches: true });
// Checked once the machine has stopped, so nothing later can have asked.
if (rendererAsked) {
	say("FAIL: the boot asked for the GL renderer");
	rmSync(data, { force: true });
	rmSync(`${data}.kwsnap`, { force: true });
	process.exit(1);
}
const screen = console_.slice(-SCREEN);
const enc = encodeSnapshot(snap);
const snapGz = gzipSync(enc, { level: 9 });

// The data disk as the snapshot left it (snapshot() sealed it).
const blocks: Array<[number, Uint8Array]> = [];
const dfd = openSync(data, "r");
const buf = new Uint8Array(1 << 20);
for (let off = 0; off < DATA_DISK_SIZE; off += buf.length) {
	const n = readSync(dfd, buf, 0, buf.length, off);
	for (let b = 0; b < n; b += BLOCK) {
		const blk = buf.subarray(b, b + BLOCK);
		if (blk.some((x) => x !== 0)) blocks.push([(off + b) / BLOCK, blk.slice()]);
	}
}
closeSync(dfd);
const tplGz = gzipSync(encodeKwsparse({ size: DATA_DISK_SIZE, blockSize: BLOCK, blocks }), { level: 9 });
rmSync(data, { force: true });
rmSync(`${data}.kwsnap`, { force: true });

const file = (b: Uint8Array, ext: string) => {
	const h = sha256(b);
	const name = `instant-${h.slice(0, 16)}.${ext}`;
	writeFileSync(`${out}/${name}`, b);
	return { file: name, sha256: h, bytes: b.byteLength };
};
const manifest = {
	kernel: sha256(kernel),
	root: sha256(new Uint8Array(readFileSync(root))),
	memoryMiB: MEMORY_MIB,
	net: true,
	gpu: true,
	dataDiskSize: DATA_DISK_SIZE,
	snapshot: file(snapGz, "snap.gz"),
	template: file(tplGz, "kwsparse.gz"),
	screen: screen.slice(Math.max(0, screen.indexOf("\n") + 1)),
};
writeFileSync(`${out}/instant.json`, JSON.stringify(manifest, null, 1) + "\n");
const mib = (n: number) => (n / 1048576).toFixed(1);
say(`snapshot: memory ${snap.memory.byteLength / 1048576} MiB, encoded ${mib(enc.byteLength)} MiB, gzip ${mib(snapGz.byteLength)} MiB`);
say(`template: ${blocks.length} blocks (${mib(blocks.length * BLOCK)} MiB), gzip ${mib(tplGz.byteLength)} MiB`);
say(`artifact: ${mib(snapGz.byteLength + tplGz.byteLength)} MiB to download`);
say("PASS");
process.exit(0);
