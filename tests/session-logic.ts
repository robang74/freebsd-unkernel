// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The page's saved-session decisions without a browser: the record's
// contents (web/src/session.ts), whether a load resumes, boots cold or
// deletes it, and Suspend when the tab is hidden, Pause and the question
// on closing (web/src/autosuspend.ts) with fake timers; GPU acceleration's
// default and when the shipped snapshot fits this load (web/src/instant.ts).
// Run by scripts/test-session.sh before the browser test.
//   node tests/session-logic.ts   -> "session-logic: PASS"
import assert from "node:assert/strict";
import { checkMeta, GPU_DEFAULT, gpuBlocker, gpuOn, resumePlan, savedTerminals, ScreenTail, sessionMeta } from "../web/src/session.ts";
import { instantFits, instantManifest, type InstantManifest } from "../web/src/instant.ts";
import { chooseDistro, distroImages, imageUrl, resumeRoot, rootRecord, rootTag, sameRoot, savedRoot } from "../web/src/distro.ts";
import { AutoSuspend, AUTO_SUSPEND_DELAY_S, AUTO_SUSPEND_HOLD_MS, AUTO_SUSPEND_SAVE_FAILURES, AUTO_SUSPEND_TRIES, autoSuspendBlocker, autoSuspendChoice,
    autoSuspendDelay, LEAVE_OFFER_MS, LEAVE_STAYED_MS, Pause, SuspendSaveError, wantLeavePrompt, type SuspendFacts } from "../web/src/autosuspend.ts";
import type { KernelSnapshot } from "../unkernel/js/core/snapshot.ts";

let failed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
	try {
		await fn();
		console.log(`${name} ok`);
	} catch (e) {
		failed++;
		console.log(`${name} FAILED: ${(e as Error).stack ?? e}`);
	}
}

const snap = { fingerprint: "abc123", memory: new Uint8Array(1024 * 1048576), ttys: [{ id: "s1" }, { id: "s3" }] } as unknown as KernelSnapshot;

await check("record", () => {
	const m = sessionMeta(snap, 42, { distro: "minimal", net: true, gpu: true, screen: "x", terminals: [{ n: 3, id: "s3" }, { n: 1, id: "s1" }, { n: 2, id: "gone" }], shown: 2 }, 7);
	assert.deepEqual(m, { saved: 7, fingerprint: "abc123", distro: "minimal", memoryMiB: 1024, net: true, gpu: true, bytes: 42, screen: "x",
	    terminals: [{ n: 1, id: "s1" }, { n: 3, id: "s3" }], shown: 0 });
	assert.equal(sessionMeta(snap, 1, { distro: "minimal", net: false, gpu: false, screen: "", terminals: [{ n: 3, id: "s3" }], shown: 3 }).shown, 3);
	assert.deepEqual(savedTerminals([{ n: 1, id: "s1" }], undefined), []);
	assert.deepEqual(checkMeta(JSON.parse(JSON.stringify(m))), m);
	// A record from a page without the GPU setting had no GPU.
	assert.equal(checkMeta(JSON.parse(JSON.stringify({ ...m, gpu: undefined })))?.gpu, false);
});

await check("record shape", () => {
	const m = sessionMeta(snap, 42, { distro: "minimal", net: true, gpu: false, screen: "", terminals: [{ n: 1, id: "s1" }], shown: 1 });
	for (const bad of [null, 3, "x", { ...m, saved: "1" }, { ...m, terminals: "t" }, { ...m, terminals: [{ n: 0, id: "a" }] },
	    { ...m, terminals: [{ n: 10, id: "a" }] }, { ...m, terminals: [{ n: 1, id: "" }] }, { ...m, terminals: [{ n: 1, id: "a" }, { n: 1, id: "b" }] },
	    { ...m, net: undefined }, { ...m, gpu: "yes" }, { ...m, shown: 10 }, { ...m, shown: 1.5 }, { ...m, bytes: Infinity },
	    { ...m, screen: "x".repeat(65537) }])
		assert.equal(checkMeta(bad), null, JSON.stringify(bad));
});

await check("GPU acceleration default", () => {
	// On by default, as unkernel.dev's guest GL; ?gpu=0 or ?gpu=1 for one load.
	assert.equal(GPU_DEFAULT, true);
	assert.equal(gpuOn(GPU_DEFAULT, null, null), true);
	assert.equal(gpuOn(true, "0", null), false);
	assert.equal(gpuOn(false, "1", null), true);
	assert.equal(gpuOn(false, null, null), false);
	assert.equal(gpuOn(true, "yes", null), true);
	// No WebGL2 on the page's thread: off, whatever was asked, with the reason.
	const fn = () => {};
	assert.equal(gpuBlocker({ OffscreenCanvas: fn, WebGL2RenderingContext: fn }), null);
	assert.match(gpuBlocker({ OffscreenCanvas: fn }) ?? "", /no WebGL2/);
	assert.match(gpuBlocker({ WebGL2RenderingContext: fn }) ?? "", /no WebGL2/);
	assert.match(gpuBlocker({ OffscreenCanvas: 1, WebGL2RenderingContext: 1 }) ?? "", /no WebGL2/);
	assert.equal(gpuOn(true, null, "no WebGL2"), false);
	assert.equal(gpuOn(true, "1", "no WebGL2"), false);
	// A switch the user never set (null) follows the saved session, so a
	// record saved under another default still resumes; else the default.
	const old = sessionMeta(snap, 1, { distro: "minimal", net: true, gpu: false, screen: "", terminals: [], shown: 0 });
	const here = (gpu: boolean) => ({ owned: true, distro: "minimal", memoryMiB: 1024, net: true, gpu });
	assert.equal(gpuOn(null, null, null), GPU_DEFAULT);
	assert.equal(gpuOn(null, null, null, old.gpu), false);
	assert.equal(resumePlan(old, here(gpuOn(null, null, null, old.gpu))).resume, true);
	assert.equal(gpuOn(null, null, null, true), true);
	// A switch the user set, or the URL, wins over the record (which is then deleted).
	assert.equal(gpuOn(true, null, null, false), true);
	assert.equal(gpuOn(false, null, null, true), false);
	assert.equal(gpuOn(null, "1", null, false), true);
	assert.equal(gpuOn(null, null, "no WebGL2", true), false);
});

await check("instant snapshot fits", () => {
	const f = { file: "instant-0123456789abcdef.snap.gz", sha256: "a".repeat(64), bytes: 10 };
	const m = { kernel: "k", root: "r", memoryMiB: 1024, net: true, gpu: true, dataDiskSize: 8 * 2 ** 30, snapshot: f, template: f, screen: "" };
	assert.equal(instantManifest({ instant: m })?.gpu, true);
	// A manifest that does not say was made without the GPU.
	assert.equal(instantManifest({ instant: { ...m, gpu: undefined } as unknown as InstantManifest })?.gpu, false);
	assert.equal(instantManifest({ instant: { ...m, gpu: "yes" } as unknown as InstantManifest }), null);
	// The default machine (GPU on) starts from the default snapshot.
	const here = { distro: "minimal", memoryMiB: 1024, net: true, gpu: gpuOn(GPU_DEFAULT, null, null), dataDiskSize: 8 * 2 ** 30 };
	assert.equal(instantFits(instantManifest({ instant: m })!, here), true);
	// Any other machine boots cold: a snapshot restores only onto its own devices.
	assert.equal(instantFits(m, { ...here, gpu: false }), false);
	assert.equal(instantFits({ ...m, gpu: false }, here), false);
	assert.equal(instantFits(m, { ...here, net: false }), false);
	assert.equal(instantFits(m, { ...here, memoryMiB: 2048 }), false);
	assert.equal(instantFits(m, { ...here, dataDiskSize: 4 * 2 ** 30 }), false);
	// Desktop boots cold: the snapshot was made on Minimal.
	assert.equal(instantFits(m, { ...here, distro: "desktop" }), false);
});

await check("resume plan", () => {
	const m = sessionMeta(snap, 1, { distro: "minimal", net: true, gpu: false, screen: "", terminals: [], shown: 0 });
	const here = { owned: true, distro: "minimal", memoryMiB: 1024, net: true, gpu: false };
	assert.deepEqual(resumePlan(m, here), { resume: true, discard: null });
	assert.deepEqual(resumePlan(null, here), { resume: false, discard: null });
	// Another tab has the data disk: the record is that tab's.
	assert.deepEqual(resumePlan(m, { ...here, owned: false }), { resume: false, discard: null });
	assert.match(resumePlan(m, { ...here, memoryMiB: 2048 }).discard ?? "", /1024 MB of memory/);
	assert.match(resumePlan(m, { ...here, net: false }).discard ?? "", /network on/);
	assert.equal(resumePlan(m, { ...here, net: false }).resume, false);
	// A session on the other image boots cold; a record from before the
	// choice ran on Minimal.
	assert.match(resumePlan(m, { ...here, distro: "desktop" }).discard ?? "", /saved on the Minimal image/);
	assert.equal(checkMeta({ ...JSON.parse(JSON.stringify(m)), distro: undefined })?.distro, "minimal");
	assert.equal(checkMeta({ ...JSON.parse(JSON.stringify(m)), distro: "../x" }), null);
	// A snapshot restores onto the machine it was taken on: GPU or none.
	assert.match(resumePlan(m, { ...here, gpu: true }).discard ?? "", /GPU acceleration off/);
	assert.equal(resumePlan({ ...m, gpu: true }, here).resume, false);
});

await check("distros", () => {
	const site = new URL("https://freebsd.example.org/x/index.html");
	const store = "https://abc123.public.blob.vercel-storage.com";
	const blob = `${store}/desktop-0123456789abcdef.uzip`;
	assert.equal(imageUrl("minimal-0123.uzip", site, store)?.href, "https://freebsd.example.org/x/minimal-0123.uzip");
	assert.equal(imageUrl(blob, site, store)?.href, blob);
	// Off-site, only the deploy's own store (fixed at build time).
	for (const bad of ["http://abc123.public.blob.vercel-storage.com/d.uzip", "https://evil.example/d.uzip",
	    "https://other99.public.blob.vercel-storage.com/d.uzip",
	    "https://abc123.public.blob.vercel-storage.com.evil.example/d.uzip", `${blob}?x=1`, "https://u@abc123.public.blob.vercel-storage.com/d.uzip",
	    "https://abc123.public.blob.vercel-storage.com:444/d.uzip", "https://abc123.public.blob.vercel-storage.com/a/d.uzip",
	    "../minimal.uzip", "javascript:alert(1)", "http://127.0.0.1:5298/d.uzip", 42])
		assert.equal(imageUrl(bad, site, store), null, String(bad));
	// A build without a store takes images beside the page only.
	assert.equal(imageUrl(blob, site, ""), null);
	assert.equal(imageUrl("minimal-0123.uzip", site, "")?.pathname, "/x/minimal-0123.uzip");
	// A development server's test pins its second local origin the same way.
	assert.equal(imageUrl("http://127.0.0.1:5298/d.uzip", new URL("http://localhost:5297/"), "http://127.0.0.1:5298")?.port, "5298");
	assert.equal(imageUrl("http://127.0.0.1:5299/d.uzip", new URL("http://localhost:5297/"), "http://127.0.0.1:5298"), null);
	const b = { files: { kernel: "k.wasm", root: "minimal-old.uzip" }, distros: [
		{ name: "minimal", url: "minimal-new.uzip", size: 5, sha256: "a".repeat(64), image: "minimal-1" },
		{ name: "desktop", url: blob, size: 7, sha256: "b".repeat(64), image: "desktop-1" },
		{ name: "other", url: "o.uzip", size: 1 }] };
	const have = distroImages(b, site, store);
	assert.deepEqual([...have.keys()], ["minimal", "desktop"]);
	assert.equal(have.get("desktop")?.size, 7);
	// An older deploy: Minimal only, under files.root, its size not known.
	const old = distroImages({ files: b.files }, site, store);
	assert.deepEqual([...old.keys()], ["minimal"]);
	assert.equal(old.get("minimal")?.url.pathname, "/x/minimal-old.uzip");
	assert.equal(old.get("minimal")?.size, undefined);
	assert.deepEqual(distroImages({ ...b, distros: [{ ...b.distros[1], url: "https://evil.example/d.uzip" }] }, site, store).has("desktop"), false);
	// An image in parts: every part pinned like a URL, the sizes summing to the image's.
	// (Every part but the last a multiple of the disk's 256 KiB chunk.)
	const K = 262144, part = (i: number, size: number, base = store) => ({ url: `${base}/desktop-0123456789abcdef-${K}-${i}.part`, size });
	const parted = (parts: unknown, size = K + 3) => distroImages({ ...b, distros: [{ name: "desktop", parts, size, sha256: "b".repeat(64), image: "desktop-1" }] }, site, store).get("desktop");
	const d = parted([part(0, K), part(1, 3)]);
	assert.equal(d?.url.href, part(0, K).url);
	assert.deepEqual(d?.parts?.map((p) => [p.url.href, p.size]), [[part(0, K).url, K], [part(1, 3).url, 3]]);
	for (const bad of [[], [part(0, K)], [part(0, K), part(1, 4)], [part(0, K), part(1, 3, "https://evil.example")],
	    [part(0, K), { url: part(1, 3).url, size: "3" }], [part(0, K + 3), part(1, 0)], [part(0, K), part(1, 3), part(2, 0)],
	    [part(0, K), part(1, 3.5), part(2, -0.5)], [part(0, 4), part(1, K - 1)], "x", [null]])
		assert.equal(parted(bad), undefined, JSON.stringify(bad));
	assert.equal(parted([part(0, K + 3)])?.parts?.length, 1);
	assert.equal(parted(Array.from({ length: 257 }, (_, i) => part(i, K)), 257 * K), undefined);
	assert.equal(parted(Array.from({ length: 256 }, (_, i) => part(i, K)), 256 * K)?.parts?.length, 256);
	// A warm set: [offset, length] ranges inside the image, bounded in count
	// and in bytes counted in whole chunks; a bad one is dropped, the image kept.
	const M = 1024 * K, warm = (prefetch: unknown, size = M + K, one = false) => distroImages({ ...b, distros: [
		one ? { ...b.distros[1], size, prefetch } : { name: "desktop", parts: [part(0, M), part(1, size - M)], size, sha256: "b".repeat(64), image: "desktop-1", prefetch }] },
		site, store).get("desktop");
	assert.deepEqual(warm([[M, 5], [0, 2 * K], [3, 4]])?.prefetch, [[M, 5], [0, 2 * K], [3, 4]]);
	assert.deepEqual(warm([[0, 7]], 7, true)?.prefetch, [[0, 7]]);
	assert.deepEqual(warm([[M - 1, K + 1]])?.prefetch, [[M - 1, K + 1]]);
	for (const bad of [[], "x", [[0]], [[0, 1, 2]], [[M + K, 1]], [[M, K + 1]], [[-1, 2]], [[0, 0]], [[0.5, 1]], [["0", 1]],
	    [null], [[0, 1], [Number.MAX_SAFE_INTEGER, 1]], [[1, Number.MAX_SAFE_INTEGER]]]) {
		const d = warm(bad);
		assert.ok(d && d.prefetch === undefined && d.parts?.length === 2, JSON.stringify(bad));
	}
	// 64 MiB in whole chunks: 256 one-byte ranges in 256 chunks are, one more is not.
	const big = 300 * K, ones = (n: number) => Array.from({ length: n }, (_, i) => [i * K + 1, 1]);
	assert.equal(warm(ones(256), big, true)?.prefetch?.length, 256);
	assert.equal(warm(ones(257), big, true)?.prefetch, undefined);
	// A range over a chunk boundary counts both chunks.
	assert.equal(warm([...ones(254), [255 * K - 1, 2]], big, true)?.prefetch?.length, 255);
	assert.equal(warm([...ones(255), [256 * K - 1, 2]], big, true)?.prefetch, undefined);
	// Each range counts its chunks, overlapping or not: at most 256 ranges.
	assert.equal(warm(Array.from({ length: 256 }, () => [0, 1]), big, true)?.prefetch?.length, 256);
	assert.equal(warm(Array.from({ length: 257 }, () => [0, 1]), big, true)?.prefetch, undefined);
	assert.deepEqual(chooseDistro(null, "minimal", have), { name: "minimal", warn: null });
	assert.deepEqual(chooseDistro(null, "desktop", have), { name: "desktop", warn: null });
	assert.deepEqual(chooseDistro("desktop", "minimal", have), { name: "desktop", warn: null });
	assert.match(chooseDistro("nosuch", "desktop", have).warn ?? "", /unknown distro "nosuch"/);
	assert.equal(chooseDistro("nosuch", "desktop", have).name, "minimal");
	// Not echoed unless plain (the note goes to the console).
	assert.equal(chooseDistro("\x1b[2J", "minimal", have).warn, "unknown distro: booting Minimal");
	assert.equal(imageUrl(`${blob}?`, site, store), null);
	assert.deepEqual(chooseDistro(null, "desktop", old).name, "minimal");
	assert.match(chooseDistro("desktop", "minimal", old).warn ?? "", /not on this site/);
	// A setting the visitor never chose (null) follows the saved session, as
	// GPU acceleration does; a choice or ?distro= wins over it.
	assert.deepEqual(chooseDistro(null, null, have), { name: "minimal", warn: null });
	assert.deepEqual(chooseDistro(null, null, have, "desktop"), { name: "desktop", warn: null });
	assert.deepEqual(chooseDistro(null, null, have, "minimal"), { name: "minimal", warn: null });
	assert.deepEqual(chooseDistro(null, null, have, "nosuch"), { name: "minimal", warn: null });
	assert.deepEqual(chooseDistro(null, "minimal", have, "desktop"), { name: "minimal", warn: null });
	assert.deepEqual(chooseDistro("minimal", null, have, "desktop"), { name: "minimal", warn: null });
	assert.deepEqual(chooseDistro("desktop", "minimal", have, "minimal"), { name: "desktop", warn: null });
	assert.match(chooseDistro(null, null, old, "desktop").warn ?? "", /Desktop is not on this site/);
	assert.equal(chooseDistro(null, null, old, "desktop").name, "minimal");
});

await check("screen tail", () => {
	const t = new ScreenTail(10);
	t.push("aaaa\nbbbb\n");
	t.push("cccc\n");
	assert.equal(t.text(), "cccc\n");
	t.clear();
	t.push("x");
	assert.equal(t.text(), "x");
});

// AutoSuspend with fake timers and a fake page.
function rig(o: { delayS?: number | null; suspend?: () => Promise<"held" | "stopped"> } = {}) {
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let next = 1;
	const log: string[] = [];
	const calls: string[] = [];
	const f: SuspendFacts = { running: true, suspending: false, held: false, interacted: true, hidden: false };
	const a = new AutoSuspend({
		get delayS() { return o.delayS === undefined ? AUTO_SUSPEND_DELAY_S : o.delayS; },
		facts: () => ({ ...f }),
		suspend: () => { calls.push("suspend"); return o.suspend ? o.suspend() : Promise.resolve("held"); },
		resume: () => { calls.push("resume"); },
		continue: () => { calls.push("continue"); return Promise.resolve(true); },
		stopHeld: () => { calls.push("stopHeld"); return Promise.resolve(); },
		holdMs: AUTO_SUSPEND_HOLD_MS,
		log: (m) => log.push(m),
		failed: (m) => calls.push(`failed: ${m}`),
		setTimeout: (fn, ms) => { timers.set(next, { fn, ms }); return next++; },
		clearTimeout: (t) => { timers.delete(t as number); },
	});
	const fire = async (ms: number) => {
		const e = [...timers.entries()].find(([, t]) => t.ms === ms);
		assert.ok(e, `a ${ms} ms timer`);
		timers.delete(e[0]);
		e[1].fn();
		await new Promise((r) => setTimeout(r, 0));
	};
	return { a, f, timers, log, calls, fire };
}

await check("autosuspend off", () => {
	const r = rig({ delayS: null });
	r.f.hidden = true;
	r.a.hidden();
	assert.equal(r.a.state, "idle");
	assert.equal(r.timers.size, 0);
});

await check("autosuspend untouched machine", () => {
	const r = rig();
	r.f.interacted = false;
	r.f.hidden = true;
	r.a.hidden();
	assert.equal(r.a.state, "idle");
	assert.match(r.log.join(), /nothing to keep/);
});

await check("autosuspend shown before the delay", () => {
	const r = rig();
	r.f.hidden = true;
	r.a.hidden();
	assert.equal(r.a.state, "armed");
	r.f.hidden = false;
	r.a.shown();
	assert.equal(r.a.state, "idle");
	assert.equal(r.timers.size, 0);
	assert.deepEqual(r.calls, []);
});

await check("autosuspend hold, continue", async () => {
	const r = rig();
	r.f.hidden = true;
	r.a.hidden();
	await r.fire(AUTO_SUSPEND_DELAY_S * 1000);
	assert.equal(r.a.state, "held");
	r.f.hidden = false;
	r.a.shown();
	await new Promise((x) => setTimeout(x, 0));
	assert.equal(r.a.state, "idle");
	assert.deepEqual(r.calls, ["suspend", "continue"]);
});

await check("autosuspend hold becomes a stop, then resumes", async () => {
	const r = rig();
	r.f.hidden = true;
	r.a.hidden();
	await r.fire(AUTO_SUSPEND_DELAY_S * 1000);
	await r.fire(AUTO_SUSPEND_HOLD_MS);
	assert.equal(r.a.state, "done");
	r.f.hidden = false;
	r.a.shown();
	assert.deepEqual(r.calls, ["suspend", "stopHeld", "resume"]);
});

await check("autosuspend refused, retried", async () => {
	const r = rig({ suspend: () => Promise.reject(new Error("pid 7 (sleep) is stopped")) });
	r.f.hidden = true;
	r.a.hidden();
	await r.fire(AUTO_SUSPEND_DELAY_S * 1000);
	for (let i = 1; i < AUTO_SUSPEND_TRIES; i++)
		await r.fire(1000);
	assert.equal(r.a.state, "idle");
	assert.equal(r.calls.filter((c) => c === "suspend").length, AUTO_SUSPEND_TRIES);
	assert.match(r.log.at(-1)!, /pid 7 \(sleep\) is stopped.*runs on/);
	assert.match(r.calls.at(-1)!, /^failed: .*pid 7/);
});

await check("autosuspend failed saves turn it off", async () => {
	const r = rig({ suspend: () => Promise.reject(new SuspendSaveError("no room")) });
	for (let i = 0; i < AUTO_SUSPEND_SAVE_FAILURES; i++) {
		r.f.hidden = true;
		r.a.hidden();
		await r.fire(AUTO_SUSPEND_DELAY_S * 1000);
		r.f.hidden = false;
		r.a.shown();
	}
	assert.equal(r.a.state, "off");
	r.f.hidden = true;
	r.a.hidden();
	assert.equal(r.timers.size, 0);
});

await check("autosuspend defaults: at once on phones and tablets, off on desktops", () => {
	assert.equal(autoSuspendDelay(null, true), 0);
	assert.equal(autoSuspendDelay(null, false), null);
	assert.equal(autoSuspendDelay(true, false), AUTO_SUSPEND_DELAY_S);
	assert.equal(autoSuspendDelay(true, true), 0);
	assert.equal(autoSuspendDelay(false, true), null);
	// A stored switch the user never touched ("auto": false, written either way) is the device's default.
	assert.equal(autoSuspendChoice({}), null);
	assert.equal(autoSuspendChoice({ auto: false }), null);
	assert.equal(autoSuspendChoice({ auto: true }), true);
	assert.equal(autoSuspendChoice({ autoSuspend: false, auto: true }), false);
	assert.equal(autoSuspendChoice({ autoSuspend: true }), true);
	assert.equal(autoSuspendChoice({ autoSuspend: "yes" }), null);
});

const F = (o: Partial<SuspendFacts> = {}): SuspendFacts => ({ running: true, suspending: false, interacted: true, hidden: true, ...o });

await check("leave question: a used machine that runs or is being saved", () => {
	assert.equal(wantLeavePrompt(F({ hidden: false }), true), true);
	assert.equal(wantLeavePrompt(F({ running: false, suspending: true }), true), true); // Pause saving: closing now loses it
	assert.equal(wantLeavePrompt(F({ running: false }), true), false); // stopped, suspended or booting
	assert.equal(wantLeavePrompt(F({ interacted: false }), true), false);
	assert.equal(wantLeavePrompt(F(), false), false); // Settings: off
	assert.equal(wantLeavePrompt(F({ running: false, suspending: true, held: true }), true), false); // paused: saved
	assert.ok(LEAVE_STAYED_MS > 0 && LEAVE_OFFER_MS >= 5000 && LEAVE_OFFER_MS <= 15000);
});

await check("autosuspend blocker", () => {
	assert.equal(autoSuspendBlocker(F(), 0), null);
	assert.equal(autoSuspendBlocker(F(), null), "off");
	assert.equal(autoSuspendBlocker(F({ hidden: false }), 0), "the tab is shown");
	assert.equal(autoSuspendBlocker(F({ running: false, suspending: true, held: true }), 0), "paused");
	assert.equal(autoSuspendBlocker(F({ running: false, suspending: true }), 0), "a suspend is in progress");
	assert.equal(autoSuspendBlocker(F({ running: false }), 0), "the system is not running");
	assert.match(autoSuspendBlocker(F({ interacted: false }), 0)!, /nothing to keep/);
});

await check("autosuspend at once", () => {
	const r = rig({ delayS: 0 });
	r.f.hidden = true;
	assert.equal(r.a.hidden(), true); // started before the hidden page may be frozen
	assert.equal(r.a.state, "saving");
	assert.equal(r.timers.size, 0);
	assert.deepEqual(r.calls, ["suspend"]);
});

await check("autosuspend failures are said once shown", async () => {
	const r = rig({ delayS: 0, suspend: () => Promise.reject(new SuspendSaveError("no room")) });
	r.f.hidden = true;
	r.a.hidden();
	await new Promise((x) => setTimeout(x, 0));
	assert.equal(r.a.state, "idle");
	assert.match(r.calls.at(-1)!, /^failed: .*no room/);
});

// A Pause and an AutoSuspend on the same facts, as on the page.
function pauseRig(delayS: number | null = 0) {
	let settle: ((e?: Error | "stopped") => void) | null = null;
	let goOn: ((ok: boolean) => void) | null = null;
	// A suspend that waits for ok() or fail(): held, stopped, or not saved.
	const save = () => {
		r.f.suspending = true;
		r.f.running = false;
		return new Promise<"held" | "stopped">((res, rej) => {
			settle = (e) => {
				settle = null;
				if (e instanceof Error) { r.f.suspending = false; r.f.running = true; rej(e); return; }
				if (e === "stopped") { r.f.suspending = false; res("stopped"); return; }
				r.f.held = true;
				res("held");
			};
		});
	};
	const r = rig({ delayS, suspend: save });
	const calls = { suspend: 0, continue: 0, stopHeld: 0, notice: [] as boolean[], failed: [] as string[] };
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let id = 0;
	const tick = () => new Promise((x) => setTimeout(x, 0));
	const pause = new Pause({
		suspend: () => { calls.suspend++; r.calls.push("pause"); return save(); },
		continue: () => {
			calls.continue++;
			return new Promise<boolean>((res) => { goOn = (ok) => { goOn = null; r.f.held = r.f.suspending = false; r.f.running = ok; res(ok); }; });
		},
		stopHeld: async () => { calls.stopHeld++; },
		holdMs: AUTO_SUSPEND_HOLD_MS,
		notice: (on) => { calls.notice.push(on); },
		log: () => {},
		failed: (m) => { calls.failed.push(m); },
		setTimeout: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
		clearTimeout: (t) => { timers.delete(t as number); },
	});
	return {
		r, pause, calls, timers,
		fire() { const all = [...timers.values()]; timers.clear(); for (const t of all) t.fn(); },
		async ok(how?: "stopped") { settle!(how); await tick(); },
		async fail(e: Error) { settle!(e); await tick(); },
		async goOn(ok = true) { goOn!(ok); await tick(); },
	};
}

await check("pause: saved and held with the tab shown; Continue goes on", async () => {
	const p = pauseRig();
	p.pause.pause();
	assert.equal(p.pause.state, "saving");
	p.pause.pause(); // a second Pause: nothing new
	assert.equal(p.calls.suspend, 1);
	await p.ok();
	assert.equal(p.pause.state, "paused");
	assert.deepEqual(p.calls.notice, [true]);
	assert.equal(p.timers.size, 1);
	assert.equal([...p.timers.values()][0]!.ms, AUTO_SUSPEND_HOLD_MS);
	assert.equal(wantLeavePrompt(p.r.f, true), false); // paused: closing asks nothing
	p.pause.continue();
	assert.equal(p.pause.state, "releasing");
	assert.deepEqual(p.calls.notice, [true, false]);
	assert.equal(p.timers.size, 0);
	await p.goOn();
	assert.equal(p.pause.state, "idle");
	assert.equal(p.r.f.running, true);
	p.pause.continue(); // not paused: nothing
	assert.equal(p.calls.continue, 1);
});

await check("pause: hiding and showing the tab neither continues it nor suspends it again", async () => {
	const p = pauseRig(0);
	p.pause.pause();
	await p.ok();
	p.r.f.hidden = true;
	assert.equal(p.r.a.hidden(), false);
	assert.equal(p.r.a.state, "idle");
	assert.deepEqual(p.r.log, []); // and quiet about it
	p.r.f.hidden = false;
	p.r.a.shown();
	assert.deepEqual(p.r.calls, ["pause"]);
	assert.equal(p.calls.continue, 0);
	assert.equal(p.pause.state, "paused");
	// Continued later, then hidden: suspending when hidden works as before.
	p.pause.continue();
	await p.goOn();
	p.r.f.hidden = true;
	assert.equal(p.r.a.hidden(), true);
	assert.deepEqual(p.r.calls, ["pause", "suspend"]);
});

await check("pause: past the hold limit it stops, and ended() says it was this pause", async () => {
	const p = pauseRig(null);
	p.pause.pause();
	await p.ok();
	p.fire();
	assert.equal(p.pause.state, "stopped");
	assert.equal(p.calls.stopHeld, 1);
	assert.deepEqual(p.calls.notice, [true, false]);
	assert.equal(p.pause.ended(), true); // the page then offers Resume
	p.pause.continue();
	assert.equal(p.calls.continue, 0);

	const q = pauseRig(null);
	assert.equal(q.pause.ended(), false); // not paused: suspended when hidden, or nobody's
	q.pause.pause();
	await q.ok();
	assert.equal(q.pause.ended(), true); // its worker died while paused
	assert.deepEqual(q.calls.notice, [true, false]);
	assert.equal(q.timers.size, 0);
	q.pause.reset(); // the next boot or resume
	q.pause.pause();
	assert.equal(q.calls.suspend, 2);

	const s = pauseRig(null);
	s.pause.pause();
	await s.ok();
	s.pause.continue();
	await s.goOn(false); // gone when asked to go on
	assert.equal(s.pause.state, "stopped");
	assert.equal(s.pause.ended(), true);
});

await check("pause: a save that fails leaves it running, and says why", async () => {
	const p = pauseRig(null);
	p.pause.pause();
	await p.fail(new SuspendSaveError("IndexedDB transaction aborted"));
	assert.equal(p.pause.state, "idle");
	assert.deepEqual(p.calls.notice, []);
	assert.equal(p.calls.failed.length, 1);
	assert.match(p.calls.failed[0]!, /IndexedDB transaction aborted/);
	p.pause.pause(); // can be tried again
	assert.equal(p.calls.suspend, 2);
	await p.ok("stopped"); // stopped instead of held: nothing to continue
	assert.equal(p.pause.state, "stopped");
	assert.deepEqual(p.calls.notice, []);
});

// A saved session records its root image and resumes on it after a deploy
// that changed the image, while the store has it; the record is pinned on
// read as build.json is.
await check("saved root", async () => {
	const site = new URL("https://user.github.io/x/"), store = "https://abc123.public.blob.vercel-storage.com";
	const K = 262144, part = (h: string, i: number, size: number) => ({ url: `${store}/desktop-${h}-${K}-${i}.part`, size });
	const img = (h: string) => distroImages({ distros: [{ name: "desktop", url: part(h, 0, K).url, parts: [part(h, 0, K), part(h, 1, 3)], size: K + 3,
	    prefetch: [[0, 10]] }] }, site, store).get("desktop")!;
	const old = img("4258f96d92a72658"), now = img("16ce3bb83fb8c473");
	const rec = rootRecord(old, site)!;
	assert.deepEqual(rec, { url: part("4258f96d92a72658", 0, K).url, size: K + 3, parts: [part("4258f96d92a72658", 0, K), part("4258f96d92a72658", 1, 3)] });
	const back = savedRoot(JSON.parse(JSON.stringify(rec)), site, store)!;
	assert.equal(sameRoot(back, old), true);
	assert.equal(sameRoot(back, now), false);
	assert.equal(back.prefetch, undefined);
	assert.equal(rootTag(back), "4258f96d");
	// Through the session record.
	const m = sessionMeta(snap, 1, { distro: "desktop", root: rec, net: false, gpu: true, screen: "", terminals: [], shown: 0 }, 7);
	assert.deepEqual(checkMeta(JSON.parse(JSON.stringify(m)))?.root, rec);
	assert.equal("root" in checkMeta(JSON.parse(JSON.stringify({ ...m, root: undefined })))!, false);
	// An image beside the page by its name; one of unknown size not at all.
	const min = distroImages({ distros: [{ name: "minimal", url: "minimal-0123abcd4567.uzip", size: 5 }] }, site, store).get("minimal")!;
	assert.deepEqual(rootRecord(min, site), { url: "minimal-0123abcd4567.uzip", size: 5 });
	assert.equal(sameRoot(savedRoot(rootRecord(min, site), site, store)!, min), true);
	assert.equal(rootTag(min), "0123abcd");
	assert.equal(rootRecord(distroImages({ files: { root: "m.uzip" } }, site, store).get("minimal")!, site), undefined);
	// A record pointing elsewhere, or not adding up, is refused.
	for (const bad of [null, 42, { ...rec, size: 0 }, { ...rec, url: "https://evil.example/d.uzip" },
	    { ...rec, parts: [{ ...rec.parts![0], url: "https://evil.example/p" }, rec.parts![1]] }, { ...rec, size: K + 4 },
	    { ...rec, url: rec.parts![1].url }, { url: "../minimal.uzip", size: 5 }, { url: "https://evil.example/m.uzip", size: 5 }])
		assert.equal(savedRoot(bad, site, store), null, JSON.stringify(bad));
	assert.equal(savedRoot(rec, site, ""), null);
	assert.equal(checkMeta(JSON.parse(JSON.stringify({ ...m, root: "x" }))), null);
	// The image a session resumes on.
	const asked: string[] = [];
	const gone = (set: boolean) => async (u: URL) => { asked.push(u.href); return set; };
	assert.equal((await resumeRoot(undefined, now, "Desktop", site, store, gone(true)) as { root: unknown }).root, now);
	assert.equal((await resumeRoot(rootRecord(now, site), now, "Desktop", site, store, gone(true)) as { root: unknown }).root, now);
	assert.deepEqual(asked, []);
	const r = await resumeRoot(rec, now, "Desktop", site, store, gone(false));
	assert.equal(r.discard, undefined);
	assert.equal(sameRoot((r as { root: typeof old }).root, old), true);
	assert.deepEqual(asked, [part("4258f96d92a72658", 0, K).url]);
	assert.deepEqual(await resumeRoot(rec, now, "Desktop", site, store, gone(true)),
	    { discard: "it was saved on Desktop image 4258f96d, which this site no longer has (it has 16ce3bb8)" });
	assert.deepEqual(await resumeRoot({ ...rec, size: 1 }, now, "Desktop", site, store, gone(false)),
	    { discard: "it was saved on a Desktop image this page does not take" });
});

console.log(failed ? `session-logic: FAIL (${failed})` : "session-logic: PASS");
process.exitCode = failed ? 1 : 0;
