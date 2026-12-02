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
// kern.arandom, the TCP ISN of one 4-tuple (instanttest isn), and a draw
// of the server's libc arc4random. A plain restore (no adoptDisks) of the
// copy is refused. Results are "instant-test: ..." lines, ending with PASS
// or FAIL.
//   node tests/instant-host.ts KERNEL.wasm ROOT.uzip DIR

import { readFileSync, rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import {
	createImageFromKwsparse, createKernel, decodeSnapshot, directBackend, NetStack, openDisk,
} from "../unkernel/js/node.ts";

const [kpath, root, dir] = process.argv.slice(2);
if (!kpath || !root || !dir) {
	process.stderr.write("usage: node tests/instant-host.ts KERNEL.wasm ROOT.uzip DIR\n");
	process.exit(2);
}
const kernel = new Uint8Array(readFileSync(kpath));
const man = JSON.parse(readFileSync(`${dir}/instant.json`, "utf8"));
let failed = false;
const note = (msg: string) => process.stdout.write(`\ninstant-test: ${msg}\n`);
function check(ok: boolean, what: string, why: string): void {
	if (ok) note(`${what} ok`);
	else {
		note(`FAIL: ${what}: ${why}`);
		failed = true;
	}
}

type Seen = { hostuuid: string; hostid: string; file: string; arandom: string; isn: number; draw: string };

async function restore(n: number, adopt: boolean): Promise<Seen | string> {
	const t0 = performance.now();
	const snap = decodeSnapshot(gunzipSync(readFileSync(`${dir}/${man.snapshot.file}`)));
	const data = `${dir}/copy-${n}.img`;
	rmSync(data, { force: true });
	rmSync(`${data}.kwsnap`, { force: true });
	await createImageFromKwsparse(data, readFileSync(`${dir}/${man.template.file}`));
	let vm;
	try {
		vm = await createKernel({
			kernel, initrd: null, memoryMiB: man.memoryMiB, vsock: true,
			disks: [await openDisk(root, { readOnly: true }), await openDisk(data)],
			net: new NetStack({ backend: directBackend() }),
			restore: snap, adoptDisks: adopt,
			onOutput: (b: Uint8Array) => process.stdout.write(b),
		});
	} catch (e) {
		rmSync(data, { force: true });
		return (e as Error).message;
	}
	const sh = async (cmd: string) => {
		const r = await vm.exec("sh", ["-c", cmd]);
		if (r.exitCode !== 0) throw new Error(`${cmd}: exit ${r.exitCode}: ${String(r.stderr).trim()}`);
		return String(r.stdout).trim();
	};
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
			isn: Number((await sh("/tmp/instanttest isn 40000")).replace(/^isn /, "")),
			draw: await sh("rm -f /tmp/rand.out; kill -USR1 $(cat /tmp/rand.pid); " +
				"for i in 1 2 3 4 5 6 7 8 9 10; do [ -s /tmp/rand.out ] && break; sleep 0.2; done; cat /tmp/rand.out"),
		};
		// The data disk is the template's file system, and takes writes.
		note(`restore ${n}: data disk ${await sh("echo instant > /var/tmp/instant && sync && cat /var/tmp/instant")}`);
		note(`restore ${n}: ${JSON.stringify(seen)}`);
		return seen;
	} finally {
		await vm.stop().catch(() => undefined);
		rmSync(data, { force: true });
		rmSync(`${data}.kwsnap`, { force: true });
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
	// One 4-tuple's ISN: with the snapshot's secret the two differ only by
	// the ISN clock (1 MiB/s and a few KiB a connection), with new secrets
	// by anything.
	const d = Math.abs((a.isn - b.isn) | 0);
	check(d > 1 << 26, "TCP ISN secret differs", `ISNs ${a.isn} and ${b.isn} are ${d} apart`);
	check(/^[0-9a-f]{8}$/.test(a.draw) && a.draw !== b.draw, "libc arc4random differs", `${a.draw} ${b.draw}`);
} catch (e) {
	note(`FAIL: ${(e as Error).message}`);
	failed = true;
}
note(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
