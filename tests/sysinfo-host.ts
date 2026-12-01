// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-sysinfo.sh: boot the distro image, take
// two samples of the page's System panel (web/src/sysinfo.ts: SAMPLE_SH
// through vm.exec, then parseSample and rates) and check that every part
// parsed into sane values. Prints "sysinfo-test: ..." lines, ending with
// PASS or FAIL.
//   node tests/sysinfo-host.ts KERNEL.wasm DISTRO.uzip
import { createKernel, openDisk } from "../unkernel/js/node.ts";
import { SAMPLE_SH, parseSample, rates } from "../web/src/sysinfo.ts";

const [kernel, distro] = process.argv.slice(2);
const decoder = new TextDecoder();
let out = "";
const say = (m: string) => process.stdout.write(`\nsysinfo-test: ${m}\n`);

const vm = await createKernel({
	kernel,
	initrd: null,
	cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
	memoryMiB: 1024,
	disks: [await openDisk(distro, { readOnly: true })],
	vsock: true,
	onOutput: (b: Uint8Array) => { out += decoder.decode(b, { stream: true }); },
});
const deadline = Date.now() + 300_000;
while (!/root@.*:~ # /.test(out)) {
	if (Date.now() > deadline) { say("FAIL: no shell prompt"); process.exit(1); }
	await new Promise((r) => setTimeout(r, 500));
}

async function sample() {
	// As the page takes it: an unprivileged user.
	const r = await vm.exec("/bin/sh", ["-c", SAMPLE_SH], { user: "nobody" });
	if (r.exitCode !== 0) { say(`FAIL: sample exit ${r.exitCode}: ${r.stderr}`); process.exit(1); }
	return parseSample(r.stdout, performance.now());
}
let a, b;
try {
	a = await sample();
	await new Promise((r) => setTimeout(r, 2000));
	b = await sample();
} catch (e) {
	say(`FAIL: exec: ${String(e)}`);
	process.exit(1);
}
const { cpu } = rates(a, b);

const fails: string[] = [];
const want = (ok: boolean, what: string) => {
	say(`${ok ? "ok" : "FAIL"}: ${what}`);
	if (!ok) fails.push(what);
};
want(/^FreeBSD 16/.test(b.os), `os "${b.os}"`);
want(b.hostname === "freebsd-unkernel", `hostname "${b.hostname}"`);
want(b.uptime !== null && b.uptime > 0 && b.uptime < 3600, `uptime ${b.uptime}`);
want(b.load.length === 3 && b.load.every((x) => x >= 0), `load ${b.load.join(" ")}`);
want(b.bootTime !== null && b.bootTime === a.bootTime, `boot time ${b.bootTime}`);
want(b.cpTime.length === 5, `cp_time ${b.cpTime.join(" ")}`);
const m = b.mem;
want(m.total > 900e6 && m.total < 1.2e9 && m.free > 0 && m.free + m.active + m.inactive + m.wired + m.laundry <= m.total * 1.01,
	`memory ${JSON.stringify(m)}`);
want(b.disks.some((d) => d.mount === "/" && d.totalKiB > 0 && d.usedKiB > 0), `disks ${JSON.stringify(b.disks)}`);
want(b.procs.some((p) => p.pid === 1 && /init/.test(p.command)) && b.procs.length > 5, `${b.procs.length} processes, init among them`);
want(b.procs.some((p) => /kwtty/.test(p.command)), "kwtty in the process list");
want(b.procs.every((p) => p.pid >= 0 && p.user && p.time && p.state), "every process has a user, a state and a time");
want(!b.procs.some((p) => /^ps -axww/.test(p.command) || /sysctl kern\.ostype/.test(p.command)),
	"the sample's own processes are left out");
const sum = cpu.user + cpu.system + cpu.interrupt + cpu.idle;
want(Math.abs(sum - 100) < 0.5 && cpu.idle >= 0, `cpu ${JSON.stringify(cpu)}`);
say(fails.length ? "FAIL" : "PASS");
process.exit(fails.length ? 1 : 0);
