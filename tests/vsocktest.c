/*-
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 *
 * AF_VSOCK in the guest, for scripts/test-vsock.sh (the host side is
 * tests/vsock-host.ts):
 *   vsocktest listen PORT             accept one connection and echo it
 *                                     until EOF, then close
 *   vsocktest connect CID PORT BYTES  send BYTES of a pattern, shut down
 *                                     the sending side, check the echo
 *   vsocktest refused CID PORT        connect() must fail: ECONNREFUSED
 *   vsocktest shutdown CID PORT       connect, shutdown(SHUT_RDWR); once
 *                                     the host answers with RST, read()
 *                                     returns EOF and SO_ERROR is 0
 * Each prints "vsocktest: <result>" lines; failures start "vsocktest: FAIL".
 */

#include <sys/types.h>
#include <sys/socket.h>

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* The sysroot's headers may predate AF_VSOCK. */
#if __has_include(<sys/vm_sockets.h>)
#include <sys/vm_sockets.h>
#else
#define	VMADDR_CID_ANY	(-1U)
#define	VMADDR_CID_HOST	2
struct sockaddr_vm {
	uint8_t		svm_len;
	sa_family_t	svm_family;
	uint16_t	svm_reserved1;
	uint32_t	svm_port;
	uint32_t	svm_cid;
	uint8_t		svm_zero[4];
};
#endif
#ifndef AF_VSOCK
#define	AF_VSOCK	45
#endif

#define	GUEST_CID	3
#define	EPHEMERAL_FIRST	49152u

static void
fail(const char *what)
{
	printf("vsocktest: FAIL: %s: %s (errno %d)\n", what, strerror(errno),
	    errno);
	exit(1);
}

/* A byte of a sequence without short periods, so misordering shows. */
static uint8_t
pattern(size_t i)
{
	uint32_t x;

	x = (uint32_t)i * 2654435761u;
	x ^= x >> 15;
	x *= 2246822519u;
	return ((uint8_t)(x >> 13));
}

static struct sockaddr_vm
vmaddr(uint32_t cid, uint32_t port)
{
	struct sockaddr_vm a;

	memset(&a, 0, sizeof(a));
	a.svm_len = sizeof(a);
	a.svm_family = AF_VSOCK;
	a.svm_cid = cid;
	a.svm_port = port;
	return (a);
}

static int
vsocket(void)
{
	int s;

	if ((s = socket(AF_VSOCK, SOCK_STREAM, 0)) < 0)
		fail("socket(AF_VSOCK)");
	return (s);
}

static void
writeall(int s, const char *buf, size_t len)
{
	ssize_t n;

	while (len > 0) {
		if ((n = write(s, buf, len)) < 0)
			fail("write");
		buf += n;
		len -= n;
	}
}

static int
do_listen(uint32_t port)
{
	struct sockaddr_vm a, peer;
	socklen_t alen;
	char buf[16384];
	size_t total;
	ssize_t n;
	int c, s;

	s = vsocket();
	a = vmaddr(VMADDR_CID_ANY, port);
	if (bind(s, (struct sockaddr *)&a, sizeof(a)) < 0)
		fail("bind");
	if (listen(s, 1) < 0)
		fail("listen");
	printf("vsocktest: listening %u\n", port);
	fflush(stdout);
	alen = sizeof(peer);
	if ((c = accept(s, (struct sockaddr *)&peer, &alen)) < 0)
		fail("accept");
	if (alen != sizeof(peer) || peer.svm_family != AF_VSOCK ||
	    peer.svm_cid != VMADDR_CID_HOST) {
		printf("vsocktest: FAIL: accept: peer cid %u family %u\n",
		    peer.svm_cid, peer.svm_family);
		return (1);
	}
	close(s);
	total = 0;
	while ((n = read(c, buf, sizeof(buf))) > 0) {
		writeall(c, buf, n);
		total += n;
	}
	if (n < 0)
		fail("read");
	/* Close with data the host may not have taken yet. */
	if (close(c) < 0)
		fail("close");
	printf("vsocktest: echoed %zu\n", total);
	return (0);
}

static int
do_connect(uint32_t cid, uint32_t port, size_t len)
{
	struct sockaddr_vm a, self;
	struct pollfd pfd;
	socklen_t alen;
	char *out, *in, extra;
	size_t sent, got;
	ssize_t n;
	int s;

	s = vsocket();
	a = vmaddr(cid, port);
	if (connect(s, (struct sockaddr *)&a, sizeof(a)) < 0)
		fail("connect");
	alen = sizeof(self);
	if (getsockname(s, (struct sockaddr *)&self, &alen) < 0)
		fail("getsockname");
	if (self.svm_cid != GUEST_CID || self.svm_port < EPHEMERAL_FIRST) {
		printf("vsocktest: FAIL: local address %u:%u\n",
		    self.svm_cid, self.svm_port);
		return (1);
	}
	out = malloc(len);
	in = malloc(len);
	if (out == NULL || in == NULL)
		fail("malloc");
	for (sent = 0; sent < len; sent++)
		out[sent] = pattern(sent);
	if (fcntl(s, F_SETFL, O_NONBLOCK) < 0)
		fail("fcntl");
	/* Write and read at once: the echo comes back while we send. */
	sent = got = 0;
	for (;;) {
		pfd.fd = s;
		pfd.events = POLLIN | (sent < len ? POLLOUT : 0);
		if (poll(&pfd, 1, 30000) <= 0)
			fail("poll");
		if ((pfd.revents & (POLLERR | POLLNVAL)) != 0) {
			errno = 0;
			fail("poll: POLLERR");
		}
		if (sent < len && (pfd.revents & POLLOUT) != 0) {
			n = write(s, out + sent, len - sent);
			if (n < 0 && errno != EAGAIN)
				fail("write");
			if (n > 0 && (sent += n) == len &&
			    shutdown(s, SHUT_WR) < 0)
				fail("shutdown");
		}
		if ((pfd.revents & (POLLIN | POLLHUP)) != 0) {
			if (got == len)
				n = read(s, &extra, 1);
			else
				n = read(s, in + got, len - got);
			if (n < 0 && errno != EAGAIN)
				fail("read");
			if (n == 0)
				break;
			if (n > 0 && (got += n) > len) {
				printf("vsocktest: FAIL: more echoed than "
				    "sent\n");
				return (1);
			}
		}
	}
	if (got != len || memcmp(in, out, len) != 0) {
		printf("vsocktest: FAIL: echo of %zu bytes: %zu back%s\n", len,
		    got, got == len ? ", different" : "");
		return (1);
	}
	if (close(s) < 0)
		fail("close");
	printf("vsocktest: connect-ok %zu\n", len);
	return (0);
}

static int
do_refused(uint32_t cid, uint32_t port)
{
	struct sockaddr_vm a;
	int s;

	s = vsocket();
	a = vmaddr(cid, port);
	if (connect(s, (struct sockaddr *)&a, sizeof(a)) == 0) {
		printf("vsocktest: FAIL: connect to %u:%u succeeded\n", cid,
		    port);
		return (1);
	}
	if (errno != ECONNREFUSED)
		fail("connect");
	close(s);
	printf("vsocktest: refused-ok\n");
	return (0);
}

static int
do_shutdown(uint32_t cid, uint32_t port)
{
	struct sockaddr_vm a, peer;
	socklen_t alen, elen;
	char c;
	int err, i, s;

	s = vsocket();
	a = vmaddr(cid, port);
	if (connect(s, (struct sockaddr *)&a, sizeof(a)) < 0)
		fail("connect");
	if (shutdown(s, SHUT_RDWR) < 0)
		fail("shutdown");
	/*
	 * Wait for the host's RST: it disconnects the socket, and then there
	 * is no peer. (The shutdown alone makes poll(2) report POLLHUP.)
	 */
	for (i = 0;; i++) {
		alen = sizeof(peer);
		if (getpeername(s, (struct sockaddr *)&peer, &alen) < 0) {
			if (errno != ENOTCONN)
				fail("getpeername");
			break;
		}
		if (i == 1000) {
			errno = ETIMEDOUT;
			fail("waiting for the host's RST");
		}
		usleep(10000);
	}
	elen = sizeof(err);
	if (getsockopt(s, SOL_SOCKET, SO_ERROR, &err, &elen) < 0)
		fail("getsockopt");
	if (err != 0) {
		errno = err;
		fail("SO_ERROR after an orderly shutdown");
	}
	if (read(s, &c, 1) != 0)
		fail("read after an orderly shutdown");
	close(s);
	printf("vsocktest: shutdown-ok\n");
	return (0);
}

int
main(int argc, char **argv)
{
	setvbuf(stdout, NULL, _IOLBF, 0);
	/* A reset connection fails a write(2) with EPIPE, reported. */
	signal(SIGPIPE, SIG_IGN);
	if (argc == 3 && strcmp(argv[1], "listen") == 0)
		return (do_listen(strtoul(argv[2], NULL, 0)));
	if (argc == 5 && strcmp(argv[1], "connect") == 0)
		return (do_connect(strtoul(argv[2], NULL, 0),
		    strtoul(argv[3], NULL, 0), strtoul(argv[4], NULL, 0)));
	if (argc == 4 && strcmp(argv[1], "refused") == 0)
		return (do_refused(strtoul(argv[2], NULL, 0),
		    strtoul(argv[3], NULL, 0)));
	if (argc == 4 && strcmp(argv[1], "shutdown") == 0)
		return (do_shutdown(strtoul(argv[2], NULL, 0),
		    strtoul(argv[3], NULL, 0)));
	fprintf(stderr, "usage: vsocktest listen PORT | "
	    "connect CID PORT BYTES | refused CID PORT | "
	    "shutdown CID PORT\n");
	return (2);
}
