// SPDX-License-Identifier: BSD-2-Clause
// Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
//
// The Wisp relay of the boot page: the guest's TCP connections (kwnet ->
// unkernel's TCP/IP stack in the page -> one WebSocket) leave from here.
// It runs as the user wisp behind nginx, which terminates TLS, checks the
// origin and limits WebSockets per client. Below this process, the
// nftables table wisp (wisp.nft) and the unit's IPAddressDeny restrict what
// the user wisp can reach, whatever this code does.
//
// Anyone can speak Wisp to this server with a forged Origin, so the relay
// itself holds the policy for each new stream, before any name lookup:
//
//   * TCP only (no UDP: no amplification);
//   * ports 80, 443, 22 and 9418 only (never mail: 25, 465, 587);
//   * a host name or an IP literal, nothing else;
//   * at most STREAMS_PER_CONN open streams per WebSocket, STREAMS_TOTAL
//     in all, and CONNECTs at RATE per second per WebSocket (BURST at
//     once): a client over the rate is disconnected;
//   * at most PENDING_PER_CONN streams of a WebSocket still resolving or
//     connecting; names are resolved DNS_CONCURRENCY at a time, and a
//     stream not connected after CONNECT_TIMEOUT ms is closed (an
//     unreachable or firewalled address would hold its slot for minutes
//     of SYN retries).
// A WebSocket with no stream for IDLE_TIMEOUT ms, or whose client has not
// taken a packet for SEND_TIMEOUT ms, is closed, so idle or stalled
// clients do not hold the server's few WebSocket slots.
// wisp-js then refuses loopback, private, link-local, CGNAT, multicast and
// reserved addresses, on the address a name resolved to, which is the one
// connected to.
//
// Each WebSocket moves at most BANDWIDTH bytes a second in each direction
// (BANDWIDTH_BURST at once): over it, the relay stops reading from the
// client (upload), or stops sending to it, which stops reading from the
// remote sockets (download). wisp-budget.sh caps the month's total.
//
// Memory is bounded by construction. Upload: a WebSocket message is at most
// MAX_PAYLOAD bytes, and each stream holds at most 2 * QUEUE of them (a
// client that ignores flow control loses the stream). A closed stream's
// remote socket is destroyed, so nothing is read for it. Download:
// a remote socket is paused once RECV_QUEUE reads (at most 64 KiB each)
// wait, and each WebSocket buffers at most about WS_BUFFER bytes towards
// the client. In all, about STREAMS_TOTAL * (2 * QUEUE * MAX_PAYLOAD +
// RECV_QUEUE * 64 KiB) plus WS_BUFFER per WebSocket.
//
// Nothing is logged but errors, which carry no destinations or addresses.
//
// Environment: WISP_LISTEN (IPv4 host:port, default 127.0.0.1:6001),
// WISP_ORIGINS (comma-separated allowed Origin values, required).

import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { WebSocketServer } from "ws";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";

const PORTS = new Set([80, 443, 22, 9418]);
const STREAMS_PER_CONN = 16;
const STREAMS_TOTAL = 64;
const RATE = 5;
const BURST = 20;
const DNS_CONCURRENCY = 8;
const PENDING_PER_CONN = 8;
const MAX_PAYLOAD = 64 * 1024;
const QUEUE = 16;
const WS_BUFFER = 512 * 1024;
const CONNECT_TIMEOUT = 10000;
const IDLE_TIMEOUT = 5 * 60 * 1000;
const SEND_TIMEOUT = 60 * 1000;
const RECV_QUEUE = 4;
const BANDWIDTH = 2 * 1000 * 1000;
const BANDWIDTH_BURST = 1000 * 1000;

const TCP = 0x01;
const HOST_BLOCKED = 0x48;
const THROTTLED = 0x49;
const TIMED_OUT = 0x43;
const NETWORK_ERROR = 0x03;

const [host, port] = (process.env.WISP_LISTEN ?? "127.0.0.1:6001").split(":");
const origins = new Set((process.env.WISP_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
if (origins.size === 0) {
	console.error("wisp: set WISP_ORIGINS to the page's origin(s)");
	process.exit(1);
}

// Name lookups, DNS_CONCURRENCY at a time. The waiting ones are bounded by
// the stream limits (PENDING_PER_CONN, STREAMS_TOTAL), and a lookup is
// never refused here: wisp-js caches failures for every client.
let lookups = 0;
const waiting = [];
async function lookup(hostname) {
	if (lookups >= DNS_CONCURRENCY)
		await new Promise((resolve) => waiting.push(resolve));
	lookups++;
	try {
		return (await dns.lookup(hostname)).address;
	} finally {
		lookups--;
		waiting.shift()?.();
	}
}

logging.set_level(logging.ERROR);

// wisp-js sends some packets without awaiting them (CONTINUE, CLOSE after
// a refusal); a send to a socket that has just closed rejects, and an
// unhandled rejection would end the process and every user's connection.
process.on("unhandledRejection", (e) => {
	console.error(`wisp: unhandled: ${e?.message ?? e}`);
});
Object.assign(wisp.options, {
	allow_udp_streams: false,
	allow_tcp_streams: true,
	port_whitelist: [...PORTS],
	allow_direct_ip: true,
	allow_private_ips: false,
	allow_loopback_ips: false,
	// Enforced below, before the lookup.
	stream_limit_total: -1,
	stream_limit_per_host: -1,
	dns_method: lookup,
	send_buffer_size: QUEUE,
	parse_real_ip: false,
	wisp_motd: null,
});

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
let streamsTotal = 0;

// An in-order put for a wisp-js AsyncQueue. Its own put() inserts at once
// when there is room but waits when the queue is full, and a waiting item
// is inserted a microtask after a slot frees: a put in between (a socket
// read that resume() delivers on nextTick, or the next WebSocket message)
// overtakes it and the stream's bytes come out of order. Here each put
// waits for the one before it. pending() counts the items not yet in.
function orderedPut(q) {
	const put = q.put.bind(q);
	let chain = Promise.resolve(), pending = 0;
	const f = (data) => {
		pending++;
		chain = chain.then(() => put(data)).then(() => { pending--; });
		return chain;
	};
	f.pending = () => pending;
	f.drained = () => chain;
	return f;
}

// wisp-js closes a stream's receive queue when the remote socket closes,
// and AsyncQueue.close() discards what is queued: the end of every
// download the client had not yet taken would be lost. Here close waits
// until the queued data has been taken, then closes.
function closeWhenDrained(q, put) {
	const close = q.close.bind(q), get_now = q.get_now.bind(q);
	let closing = false;
	const maybe = () => {
		if (closing && !q.closed && q.size === 0 && put.pending() === 0)
			close();
	};
	q.close = () => {
		closing = true;
		void put.drained().then(maybe);
	};
	q.closeNow = close;
	q.get_now = () => {
		const data = get_now();
		queueMicrotask(maybe);
		return data;
	};
}

// A token bucket of bytes: take(n) waits until n bytes fit the rate.
class Bucket {
	tokens = BANDWIDTH_BURST;
	refilled = Date.now();

	async take(n) {
		const now = Date.now();
		this.tokens = Math.min(BANDWIDTH_BURST, this.tokens + ((now - this.refilled) / 1000) * BANDWIDTH);
		this.refilled = now;
		this.tokens -= n;
		if (this.tokens < 0)
			await new Promise((r) => setTimeout(r, (-this.tokens / BANDWIDTH) * 1000));
	}
}

class Connection extends wisp.ServerConnection {
	constructor(ws, wisp_version) {
		super(ws, "/", { wisp_version });
		this.ws.send_buffer_size = WS_BUFFER;
		this.tokens = BURST;
		this.refilled = Date.now();
		this.idleSince = Date.now();
		this.idleTimer = setInterval(() => {
			if (Object.keys(this.streams).length > 0)
				this.idleSince = Date.now();
			else if (Date.now() - this.idleSince > IDLE_TIMEOUT)
				this.ws.ws.terminate();
		}, 30000);
		this.idleTimer.unref();

		// Every packet to the client goes through ws.send(), and the
		// stream tasks await it; every packet from it through ws.recv(),
		// which run() awaits, and the socket is paused while it waits.
		const up = new Bucket(), down = new Bucket();
		const aws = this.ws, send = aws.send.bind(aws), recv = aws.recv.bind(aws);
		// A send to a closed socket would wait forever in wisp-js's
		// backpressure loop (ws counts it as buffered); a client that takes
		// nothing for SEND_TIMEOUT is dropped.
		aws.send = async (packet) => {
			if (aws.ws.readyState !== aws.ws.OPEN)
				throw new Error("closed");
			const bytes = packet instanceof Uint8Array ? packet : packet.serialize().bytes;
			let timer;
			try {
				await Promise.race([send(bytes), new Promise((_, reject) => {
					timer = setTimeout(() => {
						aws.ws.terminate();
						reject(new Error("send timed out"));
					}, SEND_TIMEOUT);
				})]);
			} finally {
				clearTimeout(timer);
			}
			await down.take(bytes.length);
		};
		// Wisp is binary: a text frame ends the connection.
		aws.recv = async () => {
			const data = await recv();
			if (typeof data === "string") {
				aws.ws.terminate();
				return null;
			}
			if (data != null && data.byteLength > 0) {
				aws.ws.pause();
				try {
					await up.take(data.byteLength);
				} finally {
					aws.ws.resume();
				}
			}
			return data;
		};
	}

	create_stream(stream_id, type, hostname, port) {
		const now = Date.now();
		this.tokens = Math.min(BURST, this.tokens + ((now - this.refilled) / 1000) * RATE);
		this.refilled = now;
		if (this.tokens < 1) {
			this.ws.ws.terminate();
			return;
		}
		this.tokens--;
		if (type !== TCP || !PORTS.has(port) ||
		    (!net.isIP(hostname) && !HOSTNAME.test(hostname))) {
			this.send_close_packet(stream_id, HOST_BLOCKED).catch(() => {});
			return;
		}
		const streams = Object.values(this.streams);
		if (streams.length >= STREAMS_PER_CONN || streamsTotal >= STREAMS_TOTAL ||
		    streams.filter((s) => !s.socket.connected).length >= PENDING_PER_CONN) {
			this.send_close_packet(stream_id, THROTTLED).catch(() => {});
			return;
		}
		streamsTotal++;
		super.create_stream(stream_id, type, hostname, port);
		const stream = this.streams[stream_id];

		// Download: wisp-js reads the remote socket into its queue and
		// pauses it only between sends: pause it as soon as RECV_QUEUE
		// reads wait, in order.
		const sock = stream.socket, q = sock.data_queue, down = orderedPut(q);
		closeWhenDrained(q, down);
		// wisp-js pauses it after each read: not once the remote closed.
		const pause = sock.pause.bind(sock);
		sock.pause = () => {
			if (sock.socket)
				pause();
		};
		q.max_size = RECV_QUEUE;
		q.put = (data) => {
			const done = down(data);
			if (q.size + down.pending() >= RECV_QUEUE && sock.socket && !sock.paused) {
				sock.socket.pause();
				sock.paused = true;
			}
			return done;
		};

		// Upload: the client's DATA, in order; a client that ignores flow
		// control (2 * QUEUE packets held) loses the stream, as wisp-js
		// itself would. Once the remote has closed (the end of a download
		// still going out), there is nowhere to write: dropped.
		const up = orderedPut(stream.send_buffer);
		stream.put_data = async (data) => {
			if (sock.connected && !sock.socket)
				return;
			if (stream.send_buffer.size + up.pending() >= 2 * QUEUE) {
				await stream.close(THROTTLED);
				return;
			}
			await up(data);
		};
		// wisp-js closes a failed stream without a reason, and then sends
		// the client no CLOSE: say it was the network.
		const close = stream.close.bind(stream);
		stream.close = (reason = NETWORK_ERROR) => close(reason);

		setTimeout(() => {
			if (this.streams[stream_id] !== stream || stream.socket.connected)
				return;
			stream.socket.socket?.destroy();
			void this.close_stream(stream_id, TIMED_OUT);
		}, CONNECT_TIMEOUT).unref();
	}

	// However a stream ends, its remote connection and receive queue go
	// with it: wisp-js only half-closes the socket, and a remote that keeps
	// sending would fill the queue of a stream nobody reads. (When the
	// remote ended it, the queue has already been delivered.)
	async close_stream(stream_id, reason = null, send_packet = true) {
		const stream = this.streams[stream_id];
		if (stream != null) {
			streamsTotal--;
			stream.socket.socket?.destroy();
			stream.socket.data_queue.closeNow?.();
		}
		await super.close_stream(stream_id, reason, send_packet);
	}
}

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

// Wisp 2 when the client offers a subprotocol, as wisp-js's own server.
async function serve(ws, wisp_version) {
	const conn = new Connection(ws, wisp_version);
	try {
		await conn.setup();
		await conn.run();
	} catch {
		ws.terminate();
	} finally {
		clearInterval(conn.idleTimer);
		// run() closes the streams when the socket closes; a failure
		// may skip that, and the global count must not leak.
		for (const id of Object.keys(conn.streams))
			await conn.close_stream(id);
	}
}

const server = http.createServer((req, res) => {
	res.writeHead(404).end();
});
server.on("upgrade", (req, socket, head) => {
	// Only the Wisp endpoint "/" (wisp-js serves other paths as
	// single-stream proxies, which the page does not use), only the page.
	if (req.url !== "/" || !origins.has(req.headers.origin ?? "")) {
		socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
		return;
	}
	const version = req.headers["sec-websocket-protocol"] ? 2 : 1;
	wss.handleUpgrade(req, socket, head, (ws) => void serve(ws, version));
});
server.listen(Number(port), host, () => {
	console.log(`wisp: listening on ${host}:${port}`);
});
