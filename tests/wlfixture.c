/*
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 *
 * A Wayland client for scripts/test-wlandr.sh that speaks the wire
 * protocol by hand (no libwayland on the image): it connects to
 * $XDG_RUNTIME_DIR/wayland-0, binds wl_compositor, wl_shm and
 * xdg_wm_base, maps a 64x48 toplevel titled "wlfixture" and draws four
 * quadrants of known XRGB8888 colours into a memfd pool passed by
 * SCM_RIGHTS. It prints "wlfixture: shown" once the compositor has the
 * frame and exits 0 on xdg_toplevel.close; it answers pings meanwhile.
 *   wlfixture [seconds]   (SIGALRM after seconds, default 300)
 * Exit: 0 closed, 2 no connection, 3 the compositor hung up, 4 an error
 * event or a malformed message.
 */

#include <sys/types.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define W	64
#define H	48

/* Object ids, allocated by this client in order. */
enum {
	DISPLAY = 1, REGISTRY, SYNC0, COMPOSITOR, SHM, WM_BASE, SURFACE,
	XDG_SURFACE, TOPLEVEL, POOL, BUFFER, SYNC1
};

/* Top-left, top-right, bottom-left, bottom-right; test-wlandr's host
 * checks the same values. */
static const uint32_t quad[4] = { 0xff2040, 0x20ff40, 0x4020ff, 0xc0c0c0 };

static int sock;
static uint32_t msg[64];
static int nmsg;

static void __attribute__((noreturn))
die(int code, const char *what)
{
	printf("wlfixture: %s\n", what);
	exit(code);
}

/* Starts a request on object id with opcode op. */
static void
begin(uint32_t id, uint32_t op)
{
	msg[0] = id;
	msg[1] = op;
	nmsg = 2;
}

static void
put(uint32_t v)
{
	msg[nmsg++] = v;
}

static void
put_str(const char *s)
{
	size_t n = strlen(s) + 1;

	put(n);
	memset(&msg[nmsg], 0, (n + 3) & ~3u);
	memcpy(&msg[nmsg], s, n);
	nmsg += (n + 3) / 4;
}

/* Sends the request, with fd (if >= 0) as its one SCM_RIGHTS fd. */
static void
send_fd(int fd)
{
	char cbuf[CMSG_SPACE(sizeof(int))];
	struct iovec iov = { msg, nmsg * 4 };
	struct msghdr mh = { .msg_iov = &iov, .msg_iovlen = 1 };
	struct cmsghdr *c;

	msg[1] |= (uint32_t)(nmsg * 4) << 16;
	if (fd >= 0) {
		memset(cbuf, 0, sizeof(cbuf));
		mh.msg_control = cbuf;
		mh.msg_controllen = sizeof(cbuf);
		c = CMSG_FIRSTHDR(&mh);
		c->cmsg_level = SOL_SOCKET;
		c->cmsg_type = SCM_RIGHTS;
		c->cmsg_len = CMSG_LEN(sizeof(int));
		memcpy(CMSG_DATA(c), &fd, sizeof(int));
	}
	if (sendmsg(sock, &mh, MSG_NOSIGNAL) != nmsg * 4)
		die(3, "disconnected (send)");
}

static void
send_msg(void)
{
	send_fd(-1);
}

/* A string argument at a[*i] that fits in the n words of the message. */
static const char *
get_str(const uint32_t *a, int n, int *i)
{
	uint32_t len;
	const char *s;

	if (*i >= n)
		die(4, "malformed string");
	len = a[(*i)++];
	s = (const char *)&a[*i];
	if (len == 0 || (uint64_t)len > 4 * (uint64_t)(n - *i) || s[len - 1])
		die(4, "malformed string");
	*i += (len + 3) / 4;
	return (s);
}

/* Fills a pool with the quadrants and attaches it as the frame. */
static void
draw(void)
{
	uint32_t *px;
	int fd;

	fd = memfd_create("wlfixture", MFD_CLOEXEC);
	if (fd < 0 || ftruncate(fd, W * H * 4))
		die(4, "memfd");
	px = mmap(NULL, W * H * 4, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	if (px == MAP_FAILED)
		die(4, "mmap");
	for (int y = 0; y < H; y++)
		for (int x = 0; x < W; x++)
			px[y * W + x] = quad[(y >= H / 2) * 2 + (x >= W / 2)];
	munmap(px, W * H * 4);
	begin(SHM, 0);			/* wl_shm.create_pool */
	put(POOL);
	put(W * H * 4);
	send_fd(fd);
	close(fd);
	begin(POOL, 0);			/* wl_shm_pool.create_buffer */
	put(BUFFER);
	put(0);
	put(W);
	put(H);
	put(W * 4);
	put(1);				/* WL_SHM_FORMAT_XRGB8888 */
	send_msg();
	begin(SURFACE, 1);		/* wl_surface.attach */
	put(BUFFER);
	put(0);
	put(0);
	send_msg();
	begin(SURFACE, 2);		/* wl_surface.damage */
	put(0);
	put(0);
	put(W);
	put(H);
	send_msg();
	begin(SURFACE, 6);		/* wl_surface.commit */
	send_msg();
	begin(DISPLAY, 0);		/* wl_display.sync */
	put(SYNC1);
	send_msg();
}

int
main(int argc, char **argv)
{
	struct sockaddr_un sun = { .sun_family = AF_UNIX };
	uint32_t buf[1024], name[3] = { 0, 0, 0 };
	const char *dir = getenv("XDG_RUNTIME_DIR");
	static const char *want[3] = { "wl_compositor", "wl_shm", "xdg_wm_base" };
	size_t have = 0;
	ssize_t n;
	int drawn = 0;

	setvbuf(stdout, NULL, _IONBF, 0);
	alarm(argc > 1 ? atoi(argv[1]) : 300);
	if (!dir)
		die(2, "no XDG_RUNTIME_DIR");
	if ((size_t)snprintf(sun.sun_path, sizeof(sun.sun_path), "%s/wayland-0",
	    dir) >= sizeof(sun.sun_path))
		die(2, "XDG_RUNTIME_DIR too long");
	sock = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (sock < 0 || connect(sock, (struct sockaddr *)&sun, sizeof(sun))) {
		printf("wlfixture: connect %s: %s\n", sun.sun_path,
		    strerror(errno));
		return (2);
	}
	begin(DISPLAY, 1);		/* wl_display.get_registry */
	put(REGISTRY);
	send_msg();
	begin(DISPLAY, 0);		/* wl_display.sync */
	put(SYNC0);
	send_msg();

	for (;;) {
		n = recv(sock, (char *)buf + have, sizeof(buf) - have, 0);
		if (n <= 0)
			die(3, n < 0 ? "disconnected (recv)" : "disconnected");
		have += n;
		while (have >= 8) {
			uint32_t id = buf[0], op = buf[1] & 0xffff;
			uint32_t size = buf[1] >> 16;
			const uint32_t *a = &buf[2];
			int nw = (size - 8) / 4, i = 0;

			if (size < 8 || size % 4 || size > sizeof(buf))
				die(4, "malformed message");
			if (have < size)
				break;
			if (id == DISPLAY && op == 0) {	/* error */
				if (nw < 2)
					die(4, "malformed error");
				i = 2;
				printf("wlfixture: error %u on object %u: %s\n",
				    a[1], a[0], get_str(a, nw, &i));
				return (4);
			} else if (id == REGISTRY && op == 0) {	/* global */
				uint32_t g = a[0];
				const char *iface;

				i = 1;
				iface = get_str(a, nw, &i);
				for (int k = 0; k < 3; k++)
					if (!strcmp(iface, want[k]))
						name[k] = g;
			} else if (id == SYNC0 && op == 0) {	/* done */
				for (int k = 0; k < 3; k++) {
					if (!name[k]) {
						printf("wlfixture: no %s\n", want[k]);
						return (4);
					}
					begin(REGISTRY, 0);	/* bind */
					put(name[k]);
					put_str(want[k]);
					put(1);
					put(COMPOSITOR + k);
					send_msg();
				}
				begin(COMPOSITOR, 0);	/* create_surface */
				put(SURFACE);
				send_msg();
				begin(WM_BASE, 2);	/* get_xdg_surface */
				put(XDG_SURFACE);
				put(SURFACE);
				send_msg();
				begin(XDG_SURFACE, 1);	/* get_toplevel */
				put(TOPLEVEL);
				send_msg();
				begin(TOPLEVEL, 2);	/* set_title */
				put_str("wlfixture");
				send_msg();
				begin(SURFACE, 6);	/* commit */
				send_msg();
			} else if (id == WM_BASE && op == 0) {	/* ping */
				begin(WM_BASE, 3);	/* pong */
				put(a[0]);
				send_msg();
			} else if (id == XDG_SURFACE && op == 0) {	/* configure */
				begin(XDG_SURFACE, 4);	/* ack_configure */
				put(a[0]);
				send_msg();
				if (!drawn) {
					draw();
					drawn = 1;
				} else {
					begin(SURFACE, 6);
					send_msg();
				}
			} else if (id == SYNC1 && op == 0) {
				printf("wlfixture: shown %dx%d\n", W, H);
			} else if (id == TOPLEVEL && op == 1) {	/* close */
				printf("wlfixture: closed\n");
				return (0);
			}
			have -= size;
			memmove(buf, (char *)buf + size, have);
		}
	}
}
