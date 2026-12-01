// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The System panel (#system dialog): the guest at a glance (load, CPU,
// memory, disks, network) and its processes, sampled every INTERVAL ms
// through kwtty while the panel is open (sysinfo.ts), one sample at a
// time, as an unprivileged user. A sample that takes longer than
// SAMPLE_TIMEOUT, or is still running when the panel closes, is stopped.
// Everything is written as text (textContent), never as HTML.
import { SAMPLE_SH, parseSample, rates, type Sample } from "./sysinfo.ts";

const INTERVAL = 3000;
const SAMPLE_TIMEOUT = 10_000;
// A sample is about 100 KB with a few hundred processes.
const SAMPLE_MAX_BYTES = 4 << 20;
const MAX_PROCS = 60;

/** What the panel needs of the running kernel. */
export interface Guest {
	exec(file: string, args: readonly string[], opts: { user: string; signal: AbortSignal; maxBuffer: number }):
		Promise<{ stdout: string; exitCode: number | null }>;
}

const $ = (id: string) => document.getElementById(id)!;

function el(tag: string, cls?: string, text?: string): HTMLElement {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text !== undefined) e.textContent = text;
	return e;
}

export function bytes(n: number): string {
	const u = ["B", "KB", "MB", "GB", "TB"];
	let i = 0;
	while (n >= 1024 && i < u.length - 1) {
		n /= 1024;
		i++;
	}
	return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

function duration(s: number): string {
	const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;
	return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m ${Math.floor(s % 60)}s` : `${Math.floor(s)}s`;
}

// A labelled bar of parts (percent of the whole), with a legend.
function bar(label: string, right: string, parts: { cls: string; pct: number; name: string }[]): HTMLElement {
	const row = el("div", "meter");
	const head = el("div", "meter-head");
	head.append(el("span", "meter-label", label), el("span", "meter-value", right));
	const track = el("div", "meter-track");
	for (const p of parts) {
		const s = el("span", `seg ${p.cls}`);
		s.style.width = `${Math.max(0, Math.min(100, p.pct))}%`;
		s.title = `${p.name} ${p.pct.toFixed(1)}%`;
		track.append(s);
	}
	const legend = el("div", "meter-legend");
	for (const p of parts)
		legend.append(el("span", `key ${p.cls}`, `${p.name} ${p.pct.toFixed(0)}%`));
	row.append(head, track, legend);
	return row;
}

function render(s: Sample, prev: Sample | null) {
	const { cpu, net } = rates(prev, s);
	$("sys-summary").textContent = [
		s.os, s.hostname, s.uptime !== null ? `up ${duration(s.uptime)}` : "",
		`load ${s.load.map((x) => x.toFixed(2)).join(" ")}`,
	].filter(Boolean).join("  \u00b7  ");

	const meters = $("sys-meters");
	const parts: HTMLElement[] = [];
	parts.push(bar("CPU", prev ? `${(100 - cpu.idle).toFixed(0)}%` : "\u2026", [
		{ cls: "c1", pct: cpu.user, name: "user" },
		{ cls: "c2", pct: cpu.system, name: "system" },
		{ cls: "c3", pct: cpu.interrupt, name: "interrupt" },
	]));
	const m = s.mem, t = m.total || 1;
	parts.push(bar("Memory", `${bytes(t - m.free)} of ${bytes(t)}`, [
		{ cls: "c2", pct: (100 * m.wired) / t, name: "wired" },
		{ cls: "c1", pct: (100 * m.active) / t, name: "active" },
		{ cls: "c3", pct: (100 * (m.inactive + m.laundry)) / t, name: "inactive" },
	]));
	for (const d of s.disks)
		parts.push(bar(`Disk ${d.mount}`, `${bytes(d.usedKiB * 1024)} of ${bytes(d.totalKiB * 1024)}`, [
			{ cls: "c1", pct: d.totalKiB ? (100 * d.usedKiB) / d.totalKiB : 0, name: "used" },
		]));
	for (const i of s.net) {
		const r = net.get(i.name);
		const row = el("div", "meter");
		const head = el("div", "meter-head");
		head.append(el("span", "meter-label", `Network ${i.name}`),
			el("span", "meter-value", r ? `\u2193 ${bytes(r.rx)}/s  \u2191 ${bytes(r.tx)}/s` : "\u2026"));
		row.append(head, el("div", "meter-legend", `received ${bytes(i.rxBytes)}, sent ${bytes(i.txBytes)}`));
		parts.push(row);
	}
	meters.replaceChildren(...parts);

	const rows = [...s.procs].sort((a, b) => b.cpu - a.cpu || b.rss - a.rss).slice(0, MAX_PROCS).map((p) => {
		const tr = el("tr");
		for (const [v, cls] of [[String(p.pid), "n"], [p.user, ""], [p.cpu.toFixed(1), "n"],
			[bytes(p.rss * 1024), "n"], [p.state, ""], [p.time, "n"], [p.command, "cmd"]] as const)
			tr.append(el("td", cls, v));
		return tr;
	});
	$("sys-procs").replaceChildren(...rows);
	$("sys-count").textContent = `${s.procs.length} processes`;
}

/**
 * Wire the panel: `guest()` gives the running kernel or null. Sampling runs
 * only while the dialog is open.
 */
export function setupSystemPanel(guest: () => Guest | null, onClose: () => void) {
	const dialog = $("system") as HTMLDialogElement;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let prev: Sample | null = null;
	let gen = 0;
	let abort: AbortController | null = null;

	const status = (text: string) => { $("sys-status").textContent = text; };
	async function tick(g: number) {
		const k = guest();
		if (!k) {
			status("The system is not running.");
		} else {
			const ac = new AbortController();
			abort = ac;
			const deadline = setTimeout(() => ac.abort(), SAMPLE_TIMEOUT);
			let out: string | null = null;
			try {
				out = (await k.exec("/bin/sh", ["-c", SAMPLE_SH],
				    { user: "nobody", signal: ac.signal, maxBuffer: SAMPLE_MAX_BYTES })).stdout;
			} catch {
				if (g !== gen) return;
				prev = null;
				status(ac.signal.aborted ? "A sample took too long." : "Waiting for the guest agent (kwtty)\u2026");
			} finally {
				clearTimeout(deadline);
				abort = null;
			}
			if (g !== gen) return;
			if (out !== null) {
				const s = parseSample(out, performance.now());
				render(s, prev);
				prev = s;
				status("");
			}
		}
		if (g === gen && dialog.open)
			timer = setTimeout(() => void tick(g), INTERVAL);
	}
	$("system-open").addEventListener("click", () => {
		dialog.showModal();
		prev = null;
		void tick(++gen);
	});
	dialog.addEventListener("close", () => {
		gen++;
		clearTimeout(timer);
		abort?.abort();
		onClose();
	});
}
