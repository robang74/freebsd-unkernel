// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The host side of scripts/test-wlandr.sh: boot the kernel with the
// distro image and a tar of tests/wlfixture on the second disk, and check
// the Wayland relay the image starts (rc.d/wlandr) against wland's
// headless engine on vsock port 1023, as the page runs it:
//   - the console's login shell and kwtty's sessions have
//     XDG_RUNTIME_DIR=/var/run/xdg/root, DISPLAY=:0 and
//     WAYLAND_DISPLAY=/var/run/wayland/wayland-0, and logging out of the
//     console leaves root's runtime directory in place; another user's
//     sessions have their own XDG_RUNTIME_DIR and the same WAYLAND_DISPLAY;
//   - `wlandr --version` runs in the guest;
//   - the socket is root:video 0770 in a root:video 0750 directory, X's
//     socket root:video 0770 in a 1777 /tmp/.X11-unix of group video, and
//     `nobody` cannot connect to the relay;
//   - a user made with adduser(8) is in video (/etc/adduser.conf);
//   - with no listener on 1023 the app is refused and the relay logs
//     `no engine on link vsock:2:1023 (ConnectionRefused)`;
//   - with the engine listening, that user's fixture window arrives with
//     its pixels, and closing it there ends the fixture.
// The console goes to stdout; results are "wlandr-test: ..." lines,
// ending with PASS or FAIL.
//   node tests/wlandr-host.ts KERNEL.wasm DISTRO.uzip WLFIXTURE.tar WLAND_DIR
// WLAND_DIR holds wland's lib/ (headless.ts) of the relay's commit.

import { pathToFileURL } from "node:url";
import { createKernel, openDisk, type ExecResult } from "../unkernel/js/node.ts";

const [kernel, distro, tar, wland] = process.argv.slice(2);
if (!kernel || !distro || !tar || !wland) {
	process.stderr.write("usage: node tests/wlandr-host.ts KERNEL.wasm DISTRO.uzip WLFIXTURE.tar WLAND_DIR\n");
	process.exit(2);
}
const { createHeadless } = await import(pathToFileURL(`${wland}/lib/headless.ts`).href);

// The fixture's quadrants (tests/wlfixture.c), as RGB.
const SIZE = [64, 48];
const QUAD = [0xff2040, 0x20ff40, 0x4020ff, 0xc0c0c0];
const REFUSED = "no engine on link vsock:2:1023 (ConnectionRefused)";
const WL = "/var/run/wayland/wayland-0";
// The video member the test makes with adduser(8).
const MEMBER = "wltest";

const decoder = new TextDecoder();
let out = "";
let waiters: Array<() => void> = [];
let exited = false;

function note(msg: string): void {
	process.stdout.write(`\nwlandr-test: ${msg}\n`);
}

function fail(msg: string): never {
	note(`FAIL: ${msg}`);
	process.exit(1);
}

// Wait until the console has a line starting with `text` (after `from`),
// so that the echo of a typed command does not count.
async function line(text: string, seconds: number, from = 0): Promise<void> {
	const deadline = Date.now() + seconds * 1000;
	for (;;) {
		if (out.indexOf(`\n${text}`, from) >= 0) return;
		if (exited) fail(`the kernel exited (waiting for "${text}")`);
		if (Date.now() > deadline) fail(`no "${text}" on the console in ${seconds} s`);
		await new Promise<void>((r) => {
			waiters.push(r);
			setTimeout(r, 500);
		});
	}
}

async function within<T>(p: Promise<T>, seconds: number, what: string): Promise<T> {
	let t: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, rej) => {
		t = setTimeout(() => rej(new Error(`${what}: no answer in ${seconds} s`)), seconds * 1000);
	});
	try {
		return await Promise.race([p, timeout]);
	} catch (e) {
		fail((e as Error).message);
	} finally {
		clearTimeout(t);
	}
}

function show(r: ExecResult): string {
	return `exit ${r.exitCode} signal ${r.signal}: ${JSON.stringify(r.stdout + r.stderr)}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const vm = await createKernel({
	kernel,
	initrd: null,
	cmdline: "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip",
	memoryMiB: 1024,
	disks: [await openDisk(distro, { readOnly: true }), await openDisk(tar, { readOnly: true })],
	vsock: true,
	onOutput: (b: Uint8Array) => {
		process.stdout.write(b);
		out += decoder.decode(b, { stream: true });
		const w = waiters;
		waiters = [];
		for (const r of w) r();
	},
});
void vm.exited.then((res) => {
	exited = true;
	note(`kernel exited: ${res.reason} (code ${res.code})`);
});
const type = (s: string) => vm.write(new TextEncoder().encode(s));
const vsock = vm.vsock ?? fail("the instance has no vsock");
const sh = (cmd: string, opts = {}) => within(vm.exec("sh", ["-c", cmd], opts), 60, cmd);

// The console's login shell (getty, login(1), login.conf's setenv).
await line("root@", 300);
let mark = out.length;
type('echo "env=$XDG_RUNTIME_DIR,$DISPLAY,$WAYLAND_DISPLAY"\n');
await line("env=", 30, mark);
if (out.indexOf(`\nenv=/var/run/xdg/root,:0,${WL}\r`, mark) < 0)
	fail("the console's environment lacks XDG_RUNTIME_DIR, DISPLAY or WAYLAND_DISPLAY");
note("console env ok");
// The console's logout closes its PAM session (pam_xdg), which must leave
// root's runtime directory (kwtty's sessions use it too); getty logs root
// in again.
mark = out.length;
type("exit\n");
await line("root@", 120, mark);
note("console relogin ok");

// kwtty's sessions (account_env()).
let r = await sh('echo "$XDG_RUNTIME_DIR,$DISPLAY,$WAYLAND_DISPLAY"');
if (r.stdout.trim() !== `/var/run/xdg/root,:0,${WL}`) fail(`kwtty's environment: ${show(r)}`);
r = await sh('echo "$SDL_AUDIODRIVER,$SDL_AUDIO_DRIVER"');
if (r.stdout.trim() !== "dummy,dummy") fail(`kwtty's SDL audio driver: ${show(r)}`);
r = await sh('echo "$XDG_RUNTIME_DIR,$WAYLAND_DISPLAY"', { user: "nobody" });
if (r.stdout.trim() !== `/var/run/xdg/nobody,${WL}`) fail(`kwtty's environment for nobody: ${show(r)}`);
note("kwtty env ok");

r = await sh("/usr/libexec/wlandr --version");
if (r.exitCode !== 0 || !/wlandr/.test(r.stdout + r.stderr)) fail(`wlandr --version: ${show(r)}`);
note(`version ok: ${(r.stdout + r.stderr).trim().split("\n")[0]}`);

// The sockets: the relay's and X's are root:video 0770, the relay's in a
// directory video can search but not write; nobody is kept out.
r = await sh(`stat -f '%Mp%Lp %Su:%Sg %HT' /var/run/wayland ${WL} /tmp/.X11-unix /tmp/.X11-unix/X0`);
const MODES = "0750 root:video Directory\n0770 root:video Socket\n1777 root:video Directory\n0770 root:video Socket\n";
if (r.stdout !== MODES) fail(`the sockets' modes: ${show(r)}`);
r = await sh("tar xf /dev/kwblk1 -C /tmp && echo untar-ok");
if (r.stdout.trim() !== "untar-ok") fail(`untar: ${show(r)}`);
r = await sh("/tmp/wlfixture 30", { user: "nobody" });
if (r.exitCode !== 2 || !/Permission denied/.test(r.stdout)) fail(`nobody reached the relay: ${show(r)}`);
note("nobody refused ok");

// adduser(8) puts a new user in video (/etc/adduser.conf), which also
// opens the render node to it where there is one.
r = await sh(`printf '${MEMBER}::::::wlandr test:::\\n' > /tmp/users && adduser -q -f /tmp/users -w no && id -Gn ${MEMBER}`);
if (r.exitCode !== 0 || !/\bvideo\b/.test(r.stdout)) fail(`adduser's user is not in video: ${show(r)}`);
r = await sh("[ ! -c /dev/dri/renderD128 ] || [ -r /dev/dri/renderD128 -a -w /dev/dri/renderD128 ]", { user: MEMBER });
if (r.exitCode !== 0) fail(`${MEMBER} cannot open the render node: ${show(r)}`);
note("adduser video ok");

// No listener on 1023: the relay dials on the app's connect, is refused,
// and turns the app away.
r = await within(vm.exec("/tmp/wlfixture", ["30"]), 60, "wlfixture, no listener");
if (r.exitCode !== 3) fail(`the app was not refused: ${show(r)}`);
for (let i = 0; ; i++) {
	r = await sh(`grep -cF '${REFUSED}' /var/log/messages`);
	if (r.stdout.trim() !== "0" && r.exitCode === 0) break;
	if (i === 20) fail(`no "${REFUSED}" in /var/log/messages: ${show(r)}`);
	await sleep(500);
}
note("no listener ok");

// The engine on 1023: the video member's window arrives with the
// fixture's pixels.
const hl = await createHeadless({ link: vsock.listen(1023), width: 800, height: 600 });
const app = vm.exec("/tmp/wlfixture", ["120"], { user: MEMBER });
let got = "";
const deadline = Date.now() + 60000;
for (;;) {
	const w = hl.windows().find((x: { title: string }) => x.title === "wlfixture");
	if (w) {
		const img = hl.screenshot({ window: w.key, scale: 1 });
		const at = (x: number, y: number) => {
			const o = (y * img.width + x) * 4;
			return (img.data[o] << 16) | (img.data[o + 1] << 8) | img.data[o + 2];
		};
		const seen = [at(16, 12), at(48, 12), at(16, 36), at(48, 36)];
		got = `${img.width}x${img.height} ${seen.map((v) => v.toString(16)).join(",")}`;
		if (img.width === SIZE[0] && img.height === SIZE[1] && seen.every((v, i) => v === QUAD[i])) {
			note(`window ok: ${got}`);
			hl.close(w.key);
			break;
		}
	}
	if (Date.now() > deadline) {
		r = await sh("grep wlandr /var/log/messages | tail -20");
		note(`the relay's log:\n${r.stdout}surfaces: ${JSON.stringify(hl.surfaces())}`);
		fail(`no window with the fixture's pixels (last: ${got || "no window"})`);
	}
	await sleep(250);
}
r = await within(app, 60, "wlfixture after close");
if (r.exitCode !== 0 || !/wlfixture: shown 64x48 scale 1\n/.test(r.stdout) || !/wlfixture: closed/.test(r.stdout))
	fail(`the fixture: ${show(r)}`);
note("close ok");
hl.dispose();

type("shutdown -p now\n");
const res = await Promise.race([vm.exited, new Promise<null>((rs) => setTimeout(() => rs(null), 120000))]);
if (!res || res.code !== 0) fail(`no clean shutdown: ${res ? `${res.reason} (code ${res.code})` : "timeout"}`);
note("PASS");
process.exit(0);
