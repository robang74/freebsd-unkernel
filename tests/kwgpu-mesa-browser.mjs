// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Mesa's virgl driver on kwgpu's render node (PLAN.md section 3.13, part
// G2), in headless Chromium with WebGL2 from SwiftShader and unkernel's
// renderer (virgl.wasm; the page's ?gpu=1). scripts/test-kwgpu-mesa.sh
// serves the page and runs this. No network is used: Mesa and libdrm come
// from the local repository of scripts/mkpkgcache.sh (FreeBSD's
// packages), and our repository (scripts/mkpkgrepo.sh) from the page's
// server at pkg/<ABI>/, copied into the guest and read through the
// image's /etc/pkg/unkernel.conf with a file:// url in place of the
// site's:
//   * our repository's catalog altered after signing is refused, and so is
//     its package altered (the same size);
//   * the node has the PCI identity libdrm asks for: hw.dri.0.busid and
//     /dev/pci (root:wheel 0644) listing vendor 0x1af4 device 0x1050 there;
//   * installing Mesa takes FreeBSD's libdrm, unpatched;
//   * `eglinfo -B -p surfaceless` with no GALLIUM_DRIVER names virgl
//     (the surfaceless platform finds the node in EGL's device list,
//     drmGetDevices2; without -p eglinfo tries every platform, and the
//     result of each is logged, not checked);
//   * glread (tests/gl/glread.c) passes on virgl, and fails when told to
//     expect another colour;
//   * a snapshot while `glread -h` holds its context is refused and names
//     virtio-gpu; after it exits one is taken;
//   * with the node removed eglinfo names llvmpipe, not virgl;
//   * a guest that has our former libdrm (OLD_LIBDRM, its package; else
//     FreeBSD's annotated kwgpu-libdrm as a stand-in): rc.d/kwnotice
//     names the switch back to FreeBSD's, which `pkg install -f -r
//     <FreeBSD's repository> libdrm` makes, and is silent after.
// The ioctls glread makes and those that fail are logged ("ioctls ...",
// from truss), and the page's console errors are counted ("console ...").
// On a kernel without the node's PCI identity the identity and virgl
// checks fail (the must-fail run).
//   node tests/kwgpu-mesa-browser.mjs URL SHOTS-PREFIX REPO-TAR GLREAD "PKG-FILE ..."
// (PW: playwright-core's directory; PKG-FILEs relative to pkg/<ABI>/;
// OLD_LIBDRM: our former libdrm package, optional)
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots, repoTar, glreadBin, pkgFiles] = process.argv.slice(2);
const OLD_LIBDRM = process.env.OLD_LIBDRM ?? "";
const ABI = "FreeBSD:16:aarch64";
const OURS = "/var/cache/unkernel";
const BOOT_MS = 240_000;
const INSTALL_MS = 60 * 60_000;
const REPO = "/var/cache/wlapps";
// Our repository's one package.
const SAT = "xwayland-satellite";
const PKG = `pkg -o REPOS_DIR=${REPO}.conf -o ASSUME_ALWAYS_YES=yes`;
// The environment of the GL commands: no GALLIUM_DRIVER.
const ENV = "env -u GALLIUM_DRIVER EGL_PLATFORM=surfaceless";
// The image's entry for our repository, reading DIR: "sed ... > FILE".
const ourConf = (dir) => `sed -e 's|^\\( *url:\\).*|\\1 "file://${dir}",|' /etc/pkg/unkernel.conf`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };
const check = (cond, name, why) => cond ? ok(name) : fail(name, why);

const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI",
    "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on("pageerror", (e) => console.log("pageerror", e.message));
// The renderer's WebGL errors (formats SwiftShader lacks) come by the
// hundred: each distinct one is counted and listed at the end.
const consoleErrors = new Map();
page.on("console", (m) => m.type() === "error" && consoleErrors.set(m.text().slice(0, 200), (consoleErrors.get(m.text().slice(0, 200)) ?? 0) + 1));
page.on("dialog", (d) => d.accept().catch(() => {}));
// The repository's tar, served on a port of its own (too large for a route).
const tarServer = createServer((req, res) => {
	res.writeHead(200, { "content-type": "application/x-tar", "content-length": statSync(repoTar).size,
	    "access-control-allow-origin": "*" });
	createReadStream(repoTar).pipe(res);
});
await new Promise((r) => tarServer.listen(0, "127.0.0.1", r));
const tarUrl = `http://127.0.0.1:${tarServer.address().port}/repo.tar`;

// A guest command through the kernel handle: "status output".
const guest = (cmd, input) => page.evaluate(async ([cmd, input]) => {
	const x = await globalThis.fbsd.kernel().exec("sh", ["-c", cmd], input ? { input: new Uint8Array(input) } : undefined);
	return `${x.exitCode} ${x.stdout}${x.stderr}`;
}, [cmd, input ? [...input] : null]);
const rows = () => page.evaluate(() => document.querySelector("#term-1 .xterm-rows")?.textContent ?? "");
// A long command typed into terminal tab 1; its status from "MARK-<status>".
// The tab goes away when its shell exits, the kernel stops or the page
// reloads (the dev server reloads it on an edit under web/, and the guest
// boots again): that fails at once, naming a reload when there was one.
async function shell(cmd, mark, timeout) {
	await page.click("#tab-1");
	await page.click("#term-1 .xterm-screen");
	await page.keyboard.type(`${cmd}; echo ${mark}-$?\n`);
	const re = new RegExp(`${mark}-(\\d+)`);
	const end = Date.now() + timeout;
	for (let i = 1; ; i++) {
		const m = (await rows()).match(re);
		if (m)
			return Number(m[1]);
		if (!(await page.$("#term-1")))
			throw new Error(`terminal tab 1 closed during ${mark}: ${await page.evaluate(() => performance.timeOrigin) === origin ?
			    "its shell exited or the kernel stopped" : "the page reloaded"}`);
		if (Date.now() > end)
			throw new Error(`no ${mark} line: ${(await rows()).trimEnd().slice(-300)}`);
		if (i % 60 === 0)
			console.log(`progress ${mark}: ${(await rows()).trimEnd().slice(-120)}`);
		await sleep(1000);
	}
}
// A snapshot's outcome: "taken" or the refusal's message.
const snapshot = () => page.evaluate(async () => {
	try {
		await globalThis.fbsd.kernel().snapshot();
		return "taken";
	} catch (e) {
		return `refused: ${e?.message ?? e}`;
	}
});
// kwgpu's wired bytes, buffers and open files.
const counts = async () => (await guest("sysctl -n dev.kwgpu.0.wired dev.kwgpu.0.buffers dev.kwgpu.0.files | tr '\\n' ' '")).slice(2);
// The page's start, to tell a reload from a closed tab.
let origin;
const renderer = (out) => out.match(/renderer: (.*)/)?.[1] ?? "(none)";

try {
	await page.goto(url);
	await page.waitForFunction(() => /booted in/.test(document.getElementById("status").textContent), null, { timeout: BOOT_MS });
	ok("boot");
	origin = await page.evaluate(() => performance.timeOrigin);
	console.log(`motd: ${(await guest("head -3 /etc/motd")).slice(2).trim().split("\n")[0]}`);
	check(/^0 /.test(await guest("test -c /dev/dri/renderD128")), "render node", "no /dev/dri/renderD128");

	const r = await page.evaluate(async ([repo, tarUrl]) => {
		const b = new Uint8Array(await (await fetch(tarUrl)).arrayBuffer());
		const x = await globalThis.fbsd.kernel().exec("sh", ["-c",
		    `mkdir -p ${repo} ${repo}.conf && tar -xf - -C ${repo} && ` +
		    `printf 'wlapps: { url: "file://${repo}", signature_type: "none", enabled: yes }\\n' > ${repo}.conf/wlapps.conf`],
		    { input: b });
		return `${x.exitCode} ${x.stdout}${x.stderr}`;
	}, [REPO, tarUrl]);
	if (!/^0 /.test(r))
		throw new Error(`copying the repository: ${r}`);
	ok("repository copied");
	const put = await guest("cat > /tmp/glread && chmod 755 /tmp/glread", readFileSync(glreadBin));
	if (!/^0 /.test(put))
		throw new Error(`copying glread: ${put}`);
	// Our repository, from the page's server, as a guest would fetch it.
	const files = pkgFiles.split(" ").filter((f) => f);
	const cp = await page.evaluate(async ([files, abi, dir]) => {
		for (const f of files) {
			const r = await fetch(new URL(`pkg/${abi}/${f}`, location.href));
			if (!r.ok)
				return `${f}: HTTP ${r.status}`;
			// The path as an argument: pkg's file names have "$" in them.
			const x = await globalThis.fbsd.kernel().exec("sh", ["-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", `${dir}/${f}`],
			    { input: new Uint8Array(await r.arrayBuffer()) });
			if (x.exitCode !== 0)
				return `${f}: ${x.stdout}${x.stderr}`;
		}
		return "ok";
	}, [files, ABI, OURS]);
	if (cp !== "ok")
		throw new Error(`copying our repository: ${cp}`);
	const conf = await guest(`test -f /usr/share/keys/unkernel/pkg.pub && ${ourConf(OURS)} > ${REPO}.conf/unkernel.conf && ` +
	    `cat ${REPO}.conf/unkernel.conf`);
	if (!/^0 /.test(conf))
		throw new Error(`the image's /etc/pkg/unkernel.conf or key: ${conf}`);
	console.log(`our repository: ${files.length} files`);

	// The identity a virtio-gpu has on a VM: drm-kmod's sysctl, and
	// /dev/pci listing the device at that address.
	const id = (await guest("sysctl -n hw.dri.0.busid; stat -f '%Sp %Su:%Sg' /dev/pci; pciconf -l")).slice(2).trim();
	console.log(`identity: ${id.replace(/\n/g, " | ")}`);
	check(/^pci:0000:00:01\.0$/m.test(id) && /^crw-r--r-- root:wheel$/m.test(id) &&
	    /^kwgpu0@pci0:0:1:0:\s+class=0x038000 rev=0x01 hdr=0x00 vendor=0x1af4 device=0x1050 subvendor=0x1af4 subdevice=0x1100$/m.test(id),
	    "the node's PCI identity", id);

	await page.click("#tab-new");
	await page.waitForFunction(() => (document.querySelector("#term-1 .xterm-rows")?.textContent ?? "").includes("#"), null, { timeout: 90_000 });
	let t0 = Date.now();
	let st = await shell(`env REPOS_DIR=${REPO}.conf SIGNATURE_TYPE=none ASSUME_ALWAYS_YES=yes ` +
	    `pkg add ${REPO}/All/Hashed/pkg-[0-9]*.pkg > /tmp/pkg-pkg.log 2>&1`, "pkg-pkg", INSTALL_MS);
	if (st !== 0)
		throw new Error(`bootstrapping pkg: status ${st}: ${await guest("tail -5 /tmp/pkg-pkg.log")}`);
	{
		// Altered after signing: the catalog (data.pkg, what pkg reads)
		// with one description changed, and the package with one byte
		// changed. pkg update drops a repository whose signature fails and
		// still exits 0, so the catalog's absence is what is checked.
		const bad = (name) => `rm -rf ${OURS}-${name} ${OURS}-${name}.conf && cp -R ${OURS} ${OURS}-${name} && ` +
		    `mkdir ${OURS}-${name}.conf && ${ourConf(`${OURS}-${name}`)} > ${OURS}-${name}.conf/unkernel.conf`;
		const PB = (name) => `pkg -o REPOS_DIR=${OURS}-${name}.conf -o ASSUME_ALWAYS_YES=yes`;
		const c = await guest(`${bad("cat")} && cd ${OURS}-cat && mkdir t && tar -xf data.pkg -C t && ` +
		    "sed -i '' 's/\"comment\":\"/\"comment\":\"X/' t/data && tar --zstd -cf data.pkg -C t signature data && " +
		    `{ ${PB("cat")} update -f 2>&1; echo "rquery: $(${PB("cat")} rquery -r unkernel %n ${SAT} 2>&1)"; }`);
		console.log(`tampered catalog: ${c.replace(/\s+/g, " ").slice(-300)}`);
		check(/signature/i.test(c) && !new RegExp(`rquery: ${SAT}`).test(c),
		    "a tampered catalog is refused", c.slice(0, 400));
		// The same copy fetches before the change, so the refusal is the
		// changed byte's, not a missing file's.
		const p = await guest(`${bad("pkg")} && f=$(echo ${OURS}-pkg/All/Hashed/${SAT}-*.pkg) && ` +
		    `${PB("pkg")} update -f > /dev/null 2>&1 && ${PB("pkg")} fetch -y -r unkernel -o /tmp/goodpkg ${SAT} > /dev/null 2>&1 && ` +
		    "echo unchanged-fetched && cp \"$f\" /tmp/pkg.orig && " +
		    "n=$(stat -f %z \"$f\") && printf X | dd of=\"$f\" bs=1 seek=$((n / 2)) conv=notrunc 2>/dev/null && " +
		    "! cmp -s \"$f\" /tmp/pkg.orig && echo changed && " +
		    `rm -rf /var/cache/pkg/* && ${PB("pkg")} fetch -y -r unkernel -o /tmp/badpkg ${SAT} 2>&1; echo "status $?"`);
		console.log(`tampered package: ${p.replace(/\s+/g, " ").slice(-300)}`);
		check(/unchanged-fetched/.test(p) && /changed/.test(p) && /checksum/i.test(p) && !/status 0$/m.test(p.trim()), "a tampered package is refused", p.slice(0, 400));
	}
	st = await shell(`${PKG} install mesa-dri mesa-demos > /tmp/pkg-mesa.log 2>&1`, "pkg-mesa", INSTALL_MS);
	console.log(`time install mesa ${((Date.now() - t0) / 1000).toFixed(1)} s`);
	if (st !== 0)
		throw new Error(`pkg install mesa-dri mesa-demos: status ${st}: ${await guest("tail -8 /tmp/pkg-mesa.log")}`);
	ok("mesa installed");
	// FreeBSD's libdrm, as packed (no annotation of our former build).
	const v = (await guest("pkg query %v libdrm; pkg annotate -S libdrm repository; pkg query %At libdrm; " +
	    "pkg check -s libdrm && echo sums-ok")).slice(2).trim();
	check(/repository.*\bwlapps\s*$/m.test(v) && !/kwgpu-libdrm/.test(v) && /sums-ok/.test(v),
	    `libdrm ${v.split("\n")[0]} is FreeBSD's`, v);

	// eglinfo names virgl, chosen by the loader (no GALLIUM_DRIVER).
	const info = await guest(`${ENV} eglinfo -B -p surfaceless 2>&1`);
	console.log(`eglinfo: ${info.split("\n").filter((l) => /renderer|platform|driver|vendor/i.test(l)).join(" | ").slice(0, 600)}`);
	check(/renderer: virgl/.test(info), "eglinfo names virgl", info.slice(0, 600));
	const all = await guest(`${ENV} eglinfo -B 2>&1`);
	console.log(`eglinfo on every platform: status ${all.split(" ")[0]}: ${all.split("\n").filter((l) => /platform:|renderer|warning|error/i.test(l)).join(" | ").slice(0, 900)}`);

	// glread on virgl; told to expect another colour it fails.
	const g = await guest(`${ENV} /tmp/glread 2>&1`);
	console.log(g.slice(2).trim().split("\n").map((l) => `glread> ${l}`).join("\n"));
	check(/^0 /.test(g) && /glread: PASS/.test(g), "glread passes", g.slice(0, 400));
	check(/renderer virgl/.test(g), "glread renders on virgl", g.slice(0, 200));
	// What Mesa asked of the node: each ioctl command with its count, and
	// the ones that failed with their errno.
	const kd = await guest(`${ENV} truss -o /tmp/glread.truss /tmp/glread > /dev/null 2>&1; ` +
	    "[ -s /tmp/glread.truss ] || echo 'no truss output'; " +
	    "grep '^ioctl(' /tmp/glread.truss | sed -E 's/^ioctl\\([0-9]+,(0x[0-9a-f]+).*(= [0-9]+|ERR#[0-9]+).*/\\1 \\2/' | " +
	    "sort | uniq -c | tr -s ' \\n' ' '");
	console.log(`ioctls (count, command, result): ${kd.slice(2).trim()}`);
	// One GET_CAPS fails: pipe_loader_drm.c's native-context probe asks
	// for capset 6 (VIRTGPU_DRM_CAPSET_DRM), which the host lacks; the one
	// that passes is virgl's capset 2 (a refusal there would show a second,
	// for its fallback to capset 1). Nothing else fails.
	// truss shows no ioctl's argument, so the capsets are Mesa's source's.
	const calls = kd.slice(2).match(/\d+ 0x[0-9a-f]+ (= \d+|ERR#\d+)/g) ?? [];
	const refused = calls.filter((c) => /ERR#/.test(c));
	check(calls.includes("1 0xc0186449 = 0") && refused.length === 1 && refused[0] === "1 0xc0186449 ERR#22",
	    "only the native-context probe fails", kd.slice(0, 400));
	const bad = await guest(`${ENV} /tmp/glread -e 00ff00 2>&1`);
	check(!/^0 /.test(bad) && /glread: FAIL/.test(bad), "glread expecting 00ff00 fails", bad.slice(0, 300));

	// A snapshot while glread holds its context is refused.
	await guest(`${ENV} /tmp/glread -h > /tmp/hold.out 2>&1 & echo $! > /tmp/hold.pid`);
	for (let i = 0; i < 120 && !/holding|FAIL/.test(await guest("cat /tmp/hold.out")); i++)
		await sleep(500);
	const held = await guest("cat /tmp/hold.out");
	if (!/holding/.test(held))
		throw new Error(`glread -h did not hold: ${held}`);
	console.log(`held: wired buffers files ${await counts()}`);
	const s1 = await snapshot();
	console.log(`snapshot while held: ${s1.slice(0, 200)}`);
	check(/^refused: .*virtio-gpu/.test(s1), "snapshot refused while glread holds its context", s1);
	await guest("kill $(cat /tmp/hold.pid); sleep 1; true");
	let s2 = "";
	for (let i = 0; i < 20 && (s2 = await snapshot()) !== "taken"; i++)
		await sleep(500);
	check(s2 === "taken", "snapshot taken after glread exits", s2);
	console.log(`after: wired buffers files ${await counts()}`);

	// With the node removed Mesa falls back to llvmpipe.
	await guest("rm -f /dev/dri/renderD128 /dev/drm/128");
	const sw = await guest(`${ENV} eglinfo -B -p surfaceless 2>&1`);
	console.log(`eglinfo without the node: ${renderer(sw)}`);
	check(/renderer: llvmpipe/.test(sw) && !/renderer: virgl/.test(sw), "without the node eglinfo names llvmpipe", sw.slice(0, 400));

	// A guest that has our former libdrm (one port epoch above FreeBSD's,
	// so pkg upgrade keeps it): rc.d/kwnotice names the switch back, which
	// works, and is silent after.
	if (OLD_LIBDRM) {
		const put = await guest("cat > /tmp/old-libdrm.pkg", readFileSync(OLD_LIBDRM));
		if (!/^0 /.test(put))
			throw new Error(`copying ${OLD_LIBDRM}: ${put}`);
		const add = await guest(`${PKG} add -f /tmp/old-libdrm.pkg 2>&1`);
		if (!/^0 /.test(add))
			throw new Error(`pkg add ${OLD_LIBDRM}: ${add.slice(-300)}`);
	} else {
		const ann = await guest("pkg annotate -Ay libdrm kwgpu-libdrm stand-in 2>&1");
		if (!/^0 /.test(ann))
			throw new Error(`pkg annotate: ${ann.slice(-300)}`);
	}
	console.log(`libdrm former: ${OLD_LIBDRM ? `real (${OLD_LIBDRM})` : "stand-in (the downgrade is not checked)"}`);
	const where = async () => (await guest("pkg query %v libdrm; pkg query %At libdrm")).slice(2).replace(/\s+/g, " ").trim();
	console.log(`libdrm before the switch: ${await where()}`);
	const said = (await guest("/etc/rc.d/kwnotice start")).slice(2).trim();
	check(/pkg install -f -r FreeBSD-ports libdrm/.test(said), "rc.d/kwnotice names the switch for our former libdrm", said);
	await guest(`${PKG} upgrade > /dev/null 2>&1`);
	console.log(`libdrm after upgrade: ${await where()}`);
	await guest(`${PKG} install -f -r wlapps libdrm > /dev/null 2>&1`);
	const w = await where();
	console.log(`libdrm after install -f -r wlapps: ${w}`);
	check(/^2\.4\.\d+(_\d+)?,1\b/.test(w) && !/kwgpu-libdrm/.test(w), "install -f -r FreeBSD's repository switches back", w);
	const quiet = (await guest("/etc/rc.d/kwnotice start")).slice(2).trim();
	check(quiet === "", "rc.d/kwnotice is silent for FreeBSD's", quiet);
} catch (e) {
	fail("kwgpu-mesa", e?.stack ?? e);
	await page.screenshot({ path: `${shots}-failed.png` }).catch(() => {});
}
for (const [text, n] of consoleErrors)
	console.log(`console x${n}: ${text}`);
await browser.close();
tarServer.close();
console.log(failed ? `kwgpu-mesa-browser: FAIL (${failed})` : "kwgpu-mesa-browser: PASS");
process.exitCode = failed ? 1 : 0;
