// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Guest Vulkan (PLAN.md section 3.14) in headless Chromium with WebGPU:
// the page boots with its Vulkan setting (on by default; the URL may say
// ?vk=0), the image's ICD (/usr/lib/kw/libvulkan_kw.so, its manifest in
// /usr/share/vulkan/icd.d) talks over vsock port 1018 to unkernel's
// renderer on the page's WebGPU. scripts/test-kwvk.sh serves the page and
// runs this. No network is used: vulkan-loader and vulkan-tools come from
// the local repository of scripts/mkpkgcache.sh.
//   * `vulkaninfo --summary` names kwvk;
//   * unkernel's vk-compute (test/vk/guest) passes;
//   * Pause while tests/vk/vkhold.c runs, reload, resume: vkhold's link is
//     gone, so it ends with an error, and new programs (vk-compute,
//     vulkaninfo) work again, as unkernel's guests do after a restore.
// With VK=0 (the page's ?vk=0, the must-fail run) vulkaninfo finds no
// kwvk device and vk-compute fails; the pause step is skipped.
//   node tests/kwvk-browser.mjs URL SHOTS-PREFIX REPO-TAR VK-COMPUTE VKHOLD
// (PW: playwright-core's directory)
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const { chromium } = createRequire(`${process.env.PW}/`)("playwright-core");
const [url, shots, repoTar, computeBin, holdBin] = process.argv.slice(2);
const VK = process.env.VK !== "0";
const BOOT_MS = 240_000;
const INSTALL_MS = 60 * 60_000;
const REPO = "/var/cache/wlapps";
const PKG = `pkg -o REPOS_DIR=${REPO}.conf -o ASSUME_ALWAYS_YES=yes`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (name) => console.log(`${name} ok`);
const fail = (name, why) => { failed++; console.log(`${name} FAILED: ${why}`); };
const check = (cond, name, why) => cond ? ok(name) : fail(name, why);

// WebGPU on SwiftShader (Dawn), as unkernel's Vulkan tests use it.
const browser = await chromium.launch({ args: ["--enable-features=WebAssemblyJSPI",
    "--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on("pageerror", (e) => console.log("pageerror", e.message));
page.on("console", (m) => /\[vk\]|vk:/.test(m.text()) && console.log(`console ${m.text().slice(0, 300)}`));
page.on("dialog", (d) => d.accept().catch(() => {}));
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
const status = () => page.evaluate(() => document.getElementById("status").textContent);
const vkState = () => page.evaluate(() => globalThis.fbsd.kernel()?.vk?.status?.state ?? "(no vm.vk)");
async function until(cond, what, ms) {
	const end = Date.now() + ms;
	while (!(await cond())) {
		if (Date.now() > end)
			throw new Error(`timed out waiting for ${what}`);
		await sleep(1000);
	}
}
// vulkaninfo's device line (the ICD's errors also start with "kwvk").
const KWVK = /deviceName\s*=\s*kwvk/;
const vulkaninfo = async () => {
	// No window system: the console's DISPLAY names an X server that may
	// not run, and vulkaninfo fails on a surface it cannot make.
	const v = await guest("env -u DISPLAY -u WAYLAND_DISPLAY vulkaninfo --summary 2>&1");
	console.log(`vulkaninfo: ${v.split("\n").filter((l) => /deviceName|driverName|apiVersion|ERROR|error/.test(l)).join(" | ").slice(0, 400)}`);
	return v;
};

try {
	await page.goto(url);
	await page.waitForFunction(() => /booted in/.test(document.getElementById("status").textContent), null, { timeout: BOOT_MS });
	ok("boot");
	console.log(`vm.vk: ${await vkState()}`);
	check(/^0 /.test(await guest("test -f /usr/lib/kw/libvulkan_kw.so && grep -q libvulkan_kw /usr/share/vulkan/icd.d/kw_icd.json")),
	    "the image carries the ICD", "no /usr/lib/kw/libvulkan_kw.so or manifest");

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
	for (const [bin, name] of [[computeBin, "vk-compute"], [holdBin, "vkhold"]]) {
		const put = await guest(`cat > /tmp/${name} && chmod 755 /tmp/${name}`, readFileSync(bin));
		if (!/^0 /.test(put))
			throw new Error(`copying ${name}: ${put}`);
	}
	let t0 = Date.now();
	let st = await guest(`env REPOS_DIR=${REPO}.conf SIGNATURE_TYPE=none ASSUME_ALWAYS_YES=yes ` +
	    `pkg add ${REPO}/All/Hashed/pkg-[0-9]*.pkg > /tmp/pkg-pkg.log 2>&1 && ` +
	    `${PKG} install vulkan-loader vulkan-tools > /tmp/pkg-vk.log 2>&1; echo $?`);
	console.log(`time install ${((Date.now() - t0) / 1000).toFixed(1)} s`);
	if (!/^0 0/.test(st))
		throw new Error(`installing vulkan-loader vulkan-tools: ${st}: ${await guest("tail -5 /tmp/pkg-pkg.log /tmp/pkg-vk.log")}`);
	ok("vulkan installed");

	const info = await vulkaninfo();
	if (VK) {
		check(KWVK.test(info), "vulkaninfo names kwvk", info.slice(0, 600));
		const c = await guest("/tmp/vk-compute 2>&1");
		console.log(`vk-compute: ${c.trim().split("\n").pop()}`);
		check(/^0 /.test(c) && /vk-compute: ok/.test(c), "vk-compute passes", c.slice(0, 400));
		console.log(`vm.vk after: ${await vkState()}`);

		// A live Vulkan program at a Pause: its link does not survive.
		st = await guest("daemon -f -p /tmp/vkhold.pid sh -c 'exec /tmp/vkhold > /tmp/vkhold.log 2>&1'; echo $?");
		await until(async () => /vkhold: ready/.test(await guest("cat /tmp/vkhold.log")), "vkhold: ready", 60_000)
		    .catch(async (e) => { throw new Error(`${e.message}: daemon ${st.trim()}; log ${await guest("cat /tmp/vkhold.log; ps -ax | grep vkhol[d]")}`); });
		ok("vkhold runs");
		await page.click("#suspend");
		await until(async () => /^Paused/.test(await status()), "Paused", 120_000);
		ok("pause with vkhold running");
		await page.reload();
		await until(async () => /^Resumed/.test(await status()), "Resumed", BOOT_MS);
		ok(`resume (${await status()})`);
		await until(async () => !/^0 /.test(await guest("kill -0 $(cat /tmp/vkhold.pid) 2>/dev/null")), "vkhold to end", 60_000);
		const hl = (await guest("cat /tmp/vkhold.log")).slice(2).trim().replace(/\s+/g, " ");
		console.log(`vkhold after resume: ${hl.slice(-300)}`);
		check(/vkhold: ready/.test(hl) && /= -?\d+|read/.test(hl), "vkhold ends with a Vulkan error after the resume", hl);
		const c2 = await guest("/tmp/vk-compute 2>&1");
		check(/^0 /.test(c2) && /vk-compute: ok/.test(c2), "vk-compute passes after the resume", c2.slice(0, 400));
		check(KWVK.test(await vulkaninfo()), "vulkaninfo names kwvk after the resume", "no kwvk");
		console.log(`vm.vk at the end: ${await vkState()}`);
	} else {
		check(!KWVK.test(info), "without Vulkan vulkaninfo names no kwvk", info.slice(0, 600));
		const c = await guest("/tmp/vk-compute 2>&1");
		check(!/^0 /.test(c), "without Vulkan vk-compute fails", c.slice(0, 400));
	}
} catch (e) {
	fail("run", e?.message ?? e);
}
await page.screenshot({ path: `${shots}-${VK ? "on" : "off"}.png` }).catch(() => {});
await browser.close();
tarServer.close();
console.log(`kwvk-browser: ${failed ? "FAIL" : "PASS"}`);
process.exit(failed ? 1 : 0);
