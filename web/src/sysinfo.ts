// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The System panel's data: one sh script (SAMPLE_SH) run in the guest
// through kwtty (vm.exec) for each sample, and its parser. Sections start
// with "@name"; sysctl prints "name: value" lines, and df, netstat and ps
// print JSON (libxo), so nothing depends on column layouts. CPU use and
// network rates come from the difference of two samples of one boot
// (rates()). The script's own processes (its sh and that sh's children)
// are left out of the process list. Everything in it is the guest's to
// say: values are taken only as plain strings and numbers.

export const SAMPLE_SH = [
	"echo @self",
	"echo $$",
	"echo @now",
	"date +%s",
	"echo @sysctl",
	"sysctl kern.ostype kern.osrelease kern.hostname kern.cp_time vm.loadavg" +
	" hw.pagesize vm.stats.vm.v_page_count vm.stats.vm.v_free_count" +
	" vm.stats.vm.v_active_count vm.stats.vm.v_inactive_count" +
	" vm.stats.vm.v_laundry_count vm.stats.vm.v_wire_count kern.boottime",
	"echo @df",
	"df -k --libxo json / /data 2>/dev/null",
	"echo @net",
	"netstat -ibn --libxo json 2>/dev/null",
	"echo @ps",
	"ps -axww --libxo json -o pid,ppid,user,pcpu,rss,state,time,command 2>/dev/null",
].join("\n");

export interface Proc {
	pid: number;
	user: string;
	cpu: number;
	/** Resident memory, KiB. */
	rss: number;
	state: string;
	time: string;
	command: string;
}

export interface Sample {
	/** performance.now() when the sample was taken. */
	at: number;
	os: string;
	hostname: string;
	/** kern.boottime, seconds: a new value is a new boot. */
	bootTime: number | null;
	/** Seconds since the guest booted (by the guest's clock), or null. */
	uptime: number | null;
	load: [number, number, number];
	/** kern.cp_time: user, nice, system, interrupt, idle ticks. */
	cpTime: number[];
	/** Memory in bytes. */
	mem: { total: number; free: number; active: number; inactive: number; laundry: number; wired: number };
	disks: { mount: string; device: string; totalKiB: number; usedKiB: number }[];
	net: { name: string; rxBytes: number; txBytes: number }[];
	procs: Proc[];
}

function sections(text: string): Map<string, string> {
	const m = new Map<string, string>();
	let name = "";
	for (const line of text.split("\n")) {
		if (/^@\w+$/.test(line)) {
			name = line.slice(1);
			m.set(name, "");
		} else if (name) {
			m.set(name, m.get(name)! + line + "\n");
		}
	}
	return m;
}

function json(text: string | undefined): any {
	try {
		return text?.trim() ? JSON.parse(text) : undefined;
	} catch {
		return undefined;
	}
}

const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const num = (v: unknown): number => {
	const n = typeof v === "number" ? v : parseFloat(str(v));
	return Number.isFinite(n) ? n : 0;
};

/** Parse SAMPLE_SH's output. Missing sections give empty values. */
export function parseSample(text: string, at: number): Sample {
	const sec = sections(text);
	const sc = new Map<string, string>();
	for (const line of (sec.get("sysctl") ?? "").split("\n")) {
		const i = line.indexOf(": ");
		if (i > 0)
			sc.set(line.slice(0, i), line.slice(i + 2).trim());
	}
	const page = num(sc.get("hw.pagesize")) || 4096;
	const pages = (k: string) => num(sc.get(`vm.stats.vm.v_${k}_count`)) * page;
	const load = (sc.get("vm.loadavg") ?? "").replace(/[{}]/g, " ").trim().split(/\s+/).map(num);
	const boot = /sec = (\d+)/.exec(sc.get("kern.boottime") ?? "");
	const bootTime = boot ? Number(boot[1]) : null;
	const now = num(sec.get("now")?.trim());
	const self = num(sec.get("self")?.trim());

	const df = json(sec.get("df"))?.["storage-system-information"]?.filesystem ?? [];
	const ifs = json(sec.get("net"))?.statistics?.interface ?? [];
	const ps = json(sec.get("ps"))?.["process-information"]?.process ?? [];
	return {
		at,
		os: [sc.get("kern.ostype"), sc.get("kern.osrelease")].filter(Boolean).join(" "),
		hostname: sc.get("kern.hostname") ?? "",
		bootTime,
		uptime: bootTime !== null && now > 0 ? Math.max(0, now - bootTime) : null,
		load: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
		cpTime: (sc.get("kern.cp_time") ?? "").split(/\s+/).filter(Boolean).map(num),
		mem: {
			total: pages("page"), free: pages("free"), active: pages("active"),
			inactive: pages("inactive"), laundry: pages("laundry"), wired: pages("wire"),
		},
		disks: (Array.isArray(df) ? df : []).map((f: any) => ({
			mount: str(f["mounted-on"]), device: str(f.name),
			totalKiB: num(f["total-blocks"]), usedKiB: num(f["used-blocks"]),
		})),
		// An interface's counters are on its link-level line.
		net: (Array.isArray(ifs) ? ifs : [])
			.filter((i: any) => str(i.network).startsWith("<Link#") && str(i.name) !== "lo0")
			.map((i: any) => ({ name: str(i.name), rxBytes: num(i["received-bytes"]), txBytes: num(i["sent-bytes"]) })),
		procs: (Array.isArray(ps) ? ps : [])
			.filter((p: any) => !self || (num(p.pid) !== self && num(p.ppid) !== self))
			.map((p: any) => ({
				pid: num(p.pid), user: str(p.user), cpu: num(p["percent-cpu"]), rss: num(p.rss),
				state: str(p.state), time: str(p["cpu-time"]), command: str(p.command),
			})),
	};
}

/** CPU use (percent, by kind) and network rates (bytes/s) between two samples. */
export function rates(prev: Sample | null, cur: Sample) {
	const cpu = { user: 0, system: 0, interrupt: 0, idle: 100 };
	const net = new Map<string, { rx: number; tx: number }>();
	if (!prev || prev.bootTime !== cur.bootTime || prev.cpTime.length < 5 || cur.cpTime.length < 5)
		return { cpu, net };
	const d = cur.cpTime.map((v, i) => Math.max(0, v - (prev.cpTime[i] ?? 0)));
	const total = d.reduce((a, b) => a + b, 0);
	if (total > 0) {
		cpu.user = (100 * (d[0] + d[1])) / total;
		cpu.system = (100 * d[2]) / total;
		cpu.interrupt = (100 * d[3]) / total;
		cpu.idle = (100 * d[4]) / total;
	}
	const dt = (cur.at - prev.at) / 1000;
	for (const i of cur.net) {
		const p = prev.net.find((x) => x.name === i.name);
		if (p && dt > 0)
			net.set(i.name, { rx: Math.max(0, i.rxBytes - p.rxBytes) / dt, tx: Math.max(0, i.txBytes - p.txBytes) / dt });
	}
	return { cpu, net };
}
