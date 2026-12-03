// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-kwsnd.sh: kwsnd, the sound(4) device on
// the host's audio (PLAN.md section 3.16), under unkernel's SDK.
//   - play: the host has audio. /dev/sndstat lists kwsnd with the host's
//     rate. With virtual channels off, `cat` of one second of PCM in
//     /dev/dsp's default format (48000 Hz S16_LE stereo) reaches the host
//     unchanged: the stream is prepared in that format, its bytes after
//     the leading silence are the pattern, the stream stops and closes,
//     and the frames came at the guest's pace (no faster than real time).
//     With virtual channels at 8000 Hz U8 mono, the same `cat` plays
//     through sound(4)'s mixer and converters in that format.
//   - silent: the host has no audio: kwsnd still attaches ("no host
//     audio"), /dev/dsp takes the same `cat` and it drains on the clock.
// Results are "kwsnd-test: ..." lines, ending with PASS or FAIL.
//   node tests/kwsnd-host.ts KERNEL.wasm DISTRO.uzip [CASE...]

import { createKernel, openDisk } from "../unkernel/js/node.ts";
import type { SoundChunk, SoundEvent, SoundState } from "../unkernel/js/core/sound.ts";

const [kernelPath, distro, ...only] = process.argv.slice(2);
if (!kernelPath || !distro) {
	process.stderr.write("usage: node tests/kwsnd-host.ts KERNEL.wasm DISTRO.uzip [play|silent...]\n");
	process.exit(2);
}
const cases = only.length ? only : ["play", "silent"];

let failed = false;

function note(msg: string): void {
	process.stdout.write(`\nkwsnd-test: ${msg}\n`);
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

const RATE = 44100;		// the host's preferred rate, shown in sndstat
// One second at 48000 Hz S16_LE stereo, no frame silent.
const PATTERN = new Uint8Array(48000 * 4);
{
	const v = new DataView(PATTERN.buffer);
	for (let i = 0; i < 48000; i++) {
		v.setInt16(i * 4, 1000 + (i * 7) % 20000, true);
		v.setInt16(i * 4 + 2, -1000 - (i * 13) % 20000, true);
	}
}

/** The offset of the first frame (4 bytes) that is not silence, or -1. */
function firstSound(b: Uint8Array): number {
	for (let i = 0; i + 4 <= b.length; i += 4)
		if (b[i] || b[i + 1] || b[i + 2] || b[i + 3]) return i;
	return -1;
}

type VM = Awaited<ReturnType<typeof createKernel>>;

interface Recorder { chunks: SoundChunk[]; events: { ev: SoundEvent; state: SoundState }[] }

async function boot(sound: Recorder | null): Promise<{ vm: VM; out: () => string }> {
	let out = "";
	const decoder = new TextDecoder();
	const vm = await createKernel({
		kernel: kernelPath!, initrd: null, memoryMiB: 1024, vsock: true,
		disks: [await openDisk(distro!, { readOnly: true })],
		cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
		sound: sound ? {
			rate: RATE,
			onChunk: (c) => { sound.chunks.push(c); },
			onState: (state, ev) => { sound.events.push({ ev, state }); },
		} : false,
		onOutput: (b: Uint8Array) => {
			process.stdout.write(b);
			out += decoder.decode(b, { stream: true });
		},
	});
	const deadline = Date.now() + 300_000;
	while (!out.includes("root@") && Date.now() < deadline) await sleep(200);
	if (!out.includes("root@")) throw new Error("no shell prompt in 300 s");
	return { vm, out: () => out };
}

async function sh(vm: VM, cmd: string, input?: Uint8Array, s = 60): Promise<string> {
	const r = await within(vm.exec("sh", ["-c", cmd], input ? { input } : {}), s, cmd);
	return String(r.stdout).trim();
}

/** Plays PATTERN with `cat`; returns the seconds the guest took. */
async function play(vm: VM): Promise<number> {
	const t = await sh(vm, "s=$(date +%s.%N 2>/dev/null || date +%s); cat > /dev/dsp; echo \"$s $(date +%s.%N 2>/dev/null || date +%s)\"", PATTERN);
	const [a, b] = t.split(/\s+/).map(Number);
	return b! - a!;
}

function concat(chunks: SoundChunk[]): Uint8Array {
	const out = new Uint8Array(chunks.reduce((n, c) => n + c.data.length, 0));
	let o = 0;
	for (const c of chunks) {
		out.set(c.data, o);
		o += c.data.length;
	}
	return out;
}

async function casePlay(): Promise<void> {
	const rec: Recorder = { chunks: [], events: [] };
	const { vm, out } = await boot(rec);
	try {
		check(/pcm0: <kwsnd unkernel host audio> on nexus0/.test(out()), "play: pcm0 attaches", "no pcm0 in the boot log");
		const stat = await sh(vm, "sysctl hw.snd.verbose=1 >/dev/null; cat /dev/sndstat; ls -l /dev/dsp /dev/dsp0");
		note(`sndstat: ${stat.replace(/\n/g, " | ")}`);
		check(/kwsnd unkernel host audio.*host rate 44100 Hz/.test(stat), "play: sndstat lists kwsnd at the host's rate", stat);

		// Without virtual channels the device runs in the program's format.
		note(await sh(vm, "sysctl dev.pcm.0.play.vchans=0 2>&1"));
		const secs = await play(vm);
		await sleep(200);
		const prep = rec.events.find((e) => e.ev === "prepare")?.state.format;
		check(prep?.rate === 48000 && prep.channels === 2 && prep.format === 2,
			"play: prepared as 48000 Hz stereo S16_LE", JSON.stringify(prep));
		const evs = rec.events.map((e) => e.ev).join(",");
		check(/^open,prepare,start,.*(stop|drain),close$/.test(evs), "play: open, prepare, start, stop, close", evs);
		const got = concat(rec.chunks);
		const at = firstSound(got);
		const body = at < 0 ? new Uint8Array() : got.subarray(at, at + PATTERN.length);
		const same = body.length === PATTERN.length && body.every((b, i) => b === PATTERN[i]);
		const firstBad = body.findIndex((b, i) => b !== PATTERN[i]);
		check(same, "play: the host got the pattern unchanged",
			`${got.length} bytes, pattern at ${at}, ${body.length} of it, first difference at ${firstBad}`);
		check(at >= 0 && got.subarray(at + PATTERN.length).every((b) => b === 0), "play: only silence after it", "other bytes after the pattern");
		check(secs >= 0.9, "play: played at the guest's pace", `${secs.toFixed(2)} s for 1 s of sound`);

		// With virtual channels, through sound(4)'s mixer and converters.
		rec.chunks.length = 0;
		rec.events.length = 0;
		note(await sh(vm, "sysctl dev.pcm.0.play.vchans=1 dev.pcm.0.play.vchanformat=u8:1.0 dev.pcm.0.play.vchanrate=8000 2>&1"));
		await play(vm);
		await sleep(200);
		const vprep = rec.events.find((e) => e.ev === "prepare")?.state.format;
		check(vprep?.rate === 8000 && vprep.channels === 1 && vprep.format === 1,
			"play: vchans prepared as 8000 Hz mono U8", JSON.stringify(vprep));
		const frames = rec.chunks.reduce((n, c) => n + c.frames, 0);
		check(frames >= 8000, "play: vchans played a second's frames", `${frames} frames`);
		const vgot = concat(rec.chunks);
		check(vgot.some((b) => b !== 0x80) && vgot[vgot.length - 1] === 0x80,
			"play: vchans carried sound and ended in silence", `${vgot.length} bytes`);
	} finally {
		await vm.stop().catch(() => undefined);
	}
}

async function caseSilent(): Promise<void> {
	const { vm, out } = await boot(null);
	try {
		check(/pcm0: <kwsnd unkernel host audio> on nexus0/.test(out()), "silent: pcm0 attaches", "no pcm0 in the boot log");
		const stat = await sh(vm, "sysctl hw.snd.verbose=1 >/dev/null; cat /dev/sndstat");
		check(/kwsnd unkernel host audio.*no host audio/.test(stat), "silent: sndstat says no host audio", stat);
		const secs = await play(vm);
		check(secs >= 0.9 && secs < 30, "silent: /dev/dsp drains on the clock", `${secs.toFixed(2)} s`);
	} finally {
		await vm.stop().catch(() => undefined);
	}
}

for (const c of cases) {
	note(`case ${c}`);
	try {
		if (c === "play") await casePlay();
		else if (c === "silent") await caseSilent();
		else check(false, c, "unknown case");
	} catch (e) {
		check(false, c, (e as Error).message);
	}
}
note(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
