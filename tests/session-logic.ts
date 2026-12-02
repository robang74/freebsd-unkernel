// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The page's saved-session decisions without a browser: the record's
// contents (web/src/session.ts), whether a load resumes, boots cold or
// deletes it, and Suspend when the tab is hidden (web/src/autosuspend.ts)
// with fake timers. Run by scripts/test-session.sh before the browser test.
//   node tests/session-logic.ts   -> "session-logic: PASS"
import assert from "node:assert/strict";
import { checkMeta, resumePlan, savedTerminals, ScreenTail, sessionMeta } from "../web/src/session.ts";
import { AutoSuspend, AUTO_SUSPEND_DELAY_S, AUTO_SUSPEND_HOLD_MS, AUTO_SUSPEND_TRIES, SuspendSaveError } from "../web/src/autosuspend.ts";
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
	const m = sessionMeta(snap, 42, { net: true, screen: "x", terminals: [{ n: 3, id: "s3" }, { n: 1, id: "s1" }, { n: 2, id: "gone" }], shown: 2 }, 7);
	assert.deepEqual(m, { saved: 7, fingerprint: "abc123", memoryMiB: 1024, net: true, bytes: 42, screen: "x",
	    terminals: [{ n: 1, id: "s1" }, { n: 3, id: "s3" }], shown: 0 });
	assert.equal(sessionMeta(snap, 1, { net: false, screen: "", terminals: [{ n: 3, id: "s3" }], shown: 3 }).shown, 3);
	assert.deepEqual(savedTerminals([{ n: 1, id: "s1" }], undefined), []);
	assert.deepEqual(checkMeta(JSON.parse(JSON.stringify(m))), m);
});

await check("record shape", () => {
	const m = sessionMeta(snap, 42, { net: true, screen: "", terminals: [{ n: 1, id: "s1" }], shown: 1 });
	for (const bad of [null, 3, "x", { ...m, saved: "1" }, { ...m, terminals: "t" }, { ...m, terminals: [{ n: 0, id: "a" }] },
	    { ...m, terminals: [{ n: 10, id: "a" }] }, { ...m, terminals: [{ n: 1, id: "" }] }, { ...m, terminals: [{ n: 1, id: "a" }, { n: 1, id: "b" }] },
	    { ...m, net: undefined }, { ...m, shown: 10 }, { ...m, shown: 1.5 }, { ...m, bytes: Infinity },
	    { ...m, screen: "x".repeat(65537) }])
		assert.equal(checkMeta(bad), null, JSON.stringify(bad));
});

await check("resume plan", () => {
	const m = sessionMeta(snap, 1, { net: true, screen: "", terminals: [], shown: 0 });
	const here = { owned: true, memoryMiB: 1024, net: true };
	assert.deepEqual(resumePlan(m, here), { resume: true, discard: null });
	assert.deepEqual(resumePlan(null, here), { resume: false, discard: null });
	// Another tab has the data disk: the record is that tab's.
	assert.deepEqual(resumePlan(m, { ...here, owned: false }), { resume: false, discard: null });
	assert.match(resumePlan(m, { ...here, memoryMiB: 2048 }).discard ?? "", /1024 MB of memory/);
	assert.match(resumePlan(m, { ...here, net: false }).discard ?? "", /network on/);
	assert.equal(resumePlan(m, { ...here, net: false }).resume, false);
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
	const f = { running: true, interacted: true, hidden: false };
	const a = new AutoSuspend({
		get delayS() { return o.delayS === undefined ? AUTO_SUSPEND_DELAY_S : o.delayS; },
		facts: () => ({ ...f }),
		suspend: () => { calls.push("suspend"); return o.suspend ? o.suspend() : Promise.resolve("held"); },
		resume: () => { calls.push("resume"); },
		continue: () => { calls.push("continue"); return Promise.resolve(true); },
		stopHeld: () => { calls.push("stopHeld"); return Promise.resolve(); },
		holdMs: AUTO_SUSPEND_HOLD_MS,
		log: (m) => log.push(m),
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
	assert.equal(r.calls.length, AUTO_SUSPEND_TRIES);
	assert.match(r.log.at(-1)!, /pid 7 \(sleep\) is stopped.*runs on/);
});

await check("autosuspend failed saves turn it off", async () => {
	const r = rig({ suspend: () => Promise.reject(new SuspendSaveError("no room")) });
	for (let i = 0; i < 2; i++) {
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

console.log(failed ? `session-logic: FAIL (${failed})` : "session-logic: PASS");
process.exitCode = failed ? 1 : 0;
