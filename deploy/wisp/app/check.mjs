// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// Check a running Wisp relay from outside:
//
//   cd deploy/wisp/app && npm ci && node check.mjs [wss://... [origin]]
//
// It checks that:
//   * a wrong origin is refused;
//   * public web and ssh destinations open, and the host itself, private
//     and metadata addresses, mail ports, UDP and malformed names do not;
//   * a download of several MB through the relay is byte for byte the one
//     fetched directly (the relay once lost the end of throttled
//     downloads and reordered chunks).
// Exits 0 if all pass.

import crypto from "node:crypto";
import WebSocket from "ws";

const URL_ = process.argv[2] ?? "wss://wisp.deglitch.com/";
const ORIGIN = process.argv[3] ?? "https://freebsd.deglitch.com";
const FILE = { host: "pkg.freebsd.org", path: "/FreeBSD:16:aarch64/latest/Latest/pkg.pkg" };

const DATA = 2, CLOSE = 4;
const pkt = (type, id, payload) => {
	const b = Buffer.alloc(5 + payload.length);
	b[0] = type;
	b.writeUInt32LE(id, 1);
	payload.copy(b, 5);
	return b;
};
const connect = (id, host, port, udp = false) => {
	const p = Buffer.alloc(3 + Buffer.byteLength(host));
	p[0] = udp ? 2 : 1;
	p.writeUInt16LE(port, 1);
	p.write(host, 3);
	return pkt(1, id, p);
};

function open(origin) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(URL_, { headers: { Origin: origin } });
		ws.on("open", () => resolve(ws));
		ws.on("unexpected-response", (_, res) => reject(new Error(`HTTP ${res.statusCode}`)));
		ws.on("error", reject);
	});
}

// Opens one stream per case; a case passes when the stream gets data
// (open: true) or a CLOSE before any data (open: false).
async function destinations() {
	const host = new URL(URL_.replace(/^ws/, "http")).hostname;
	const cases = [
		{ host: "example.com", port: 80, send: "GET / HTTP/1.0\r\nHost: example.com\r\n\r\n", open: true },
		{ host: "github.com", port: 22, open: true },
		{ host: "127.0.0.1", port: 80 }, { host: "localhost", port: 22 },
		{ host: "169.254.169.254", port: 80 }, { host: "10.0.0.1", port: 80 },
		{ host: "::ffff:127.0.0.1", port: 80 }, { host, port: 443 },
		{ host: "gmail-smtp-in.l.google.com", port: 25 }, { host: "smtp.gmail.com", port: 587 },
		{ host: "8.8.8.8", port: 53, udp: true }, { host: "bad_name!", port: 80 },
	];
	const ws = await open(ORIGIN);
	ws.on("error", () => {});
	const fate = new Map();
	ws.on("message", (m) => {
		const id = m.readUInt32LE(1);
		if (!fate.has(id) && (m[0] === DATA || m[0] === CLOSE))
			fate.set(id, m[0] === DATA);
	});
	cases.forEach((c, i) => {
		ws.send(connect(i + 1, c.host, c.port, c.udp));
		if (c.send)
			ws.send(pkt(DATA, i + 1, Buffer.from(c.send)));
	});
	// The relay closes a stream that has not connected after 10 s.
	await new Promise((r) => setTimeout(r, 13000));
	ws.close();
	let ok = true;
	cases.forEach((c, i) => {
		const got = fate.get(i + 1);
		const pass = (c.open ?? false) ? got === true : got === false;
		ok &&= pass;
		console.log(`${pass ? "ok  " : "FAIL"} ${c.host}:${c.port}${c.udp ? "/udp" : ""} ${c.open ? "opens" : "refused"}`);
	});
	return ok;
}

async function download() {
	const direct = Buffer.from(await (await fetch(`https://${FILE.host}${FILE.path}`)).arrayBuffer());
	const ws = await open(ORIGIN);
	ws.on("error", () => {});
	const parts = [];
	// A relay that never closes the stream fails the check, not hangs it.
	await new Promise((resolve) => {
		setTimeout(resolve, 120000).unref();
		ws.on("message", (m) => {
			if (m[0] === DATA)
				parts.push(Buffer.from(m.subarray(5)));
			if (m[0] === CLOSE)
				resolve();
		});
		ws.send(connect(1, FILE.host, 80));
		ws.send(pkt(DATA, 1, Buffer.from(`GET ${FILE.path} HTTP/1.0\r\nHost: ${FILE.host}\r\nUser-Agent: wisp-check\r\n\r\n`)));
	});
	ws.close();
	const all = Buffer.concat(parts), body = all.subarray(all.indexOf("\r\n\r\n") + 4);
	const h = (b) => crypto.createHash("sha256").update(b).digest("hex");
	const pass = h(body) === h(direct);
	console.log(`${pass ? "ok  " : "FAIL"} download ${body.length} of ${direct.length} bytes, sha256 ${pass ? "matches" : "differs"}`);
	return pass;
}

let ok = true;
try {
	await open("https://evil.example");
	console.log("FAIL a wrong origin is accepted");
	ok = false;
} catch (e) {
	console.log(`ok   a wrong origin is refused (${e.message})`);
}
ok = (await destinations()) && ok;
ok = (await download()) && ok;
console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
