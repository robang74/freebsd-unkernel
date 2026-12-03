/*
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 *
 * A Wayland client for scripts/test-wlandr.sh and scripts/test-display.sh
 * that speaks the wire protocol by hand (no libwayland on the image): it
 * connects to $WAYLAND_DISPLAY (wayland-0 when unset; a name without a
 * leading slash is in $XDG_RUNTIME_DIR, as libwayland has it), binds
 * wl_compositor, wl_shm and xdg_wm_base, maps a toplevel titled
 * "wlfixture" and draws four quadrants of known XRGB8888 colours into a
 * memfd pool passed by SCM_RIGHTS: 64x48, or the size a configure asks for, at wl_output's scale (a buffer that
 * many times larger, wl_surface.set_buffer_scale). It prints
 * "wlfixture: shown WxH scale S" once the compositor has a frame and exits
 * 0 on xdg_toplevel.close; it answers pings meanwhile.
 * With a wl_seat and a wl_data_device_manager (each optional) it prints
 * "wlfixture: key N" for each key pressed (evdev codes), copies on a key:
 * c sets the selection to "wlfixture-copy-PID" at once, d to
 * "wlfixture-late-PID" two seconds later (printing "wlfixture: copy TEXT",
 * and "wlfixture: sent TEXT" when the compositor reads it), and reads each
 * selection it does not own, printing "wlfixture: pasted TEXT".
 *   wlfixture [seconds]   (SIGALRM after seconds, default 300)
 * Exit: 0 closed, 2 no connection, 3 the compositor hung up, 4 an error
 * event or a malformed message.
 */

#include <sys/types.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define W	64
#define H	48
#define KEY_D	32
#define KEY_C	46
#define TEXT	"text/plain;charset=utf-8"
/* The largest buffer side drawn, in device pixels. */
#define MAXPX	2048

/* Object ids, allocated by this client in order; pools, buffers and
 * callbacks from FIRST_DRAW, data sources from FIRST_SOURCE. */
enum {
	DISPLAY = 1, REGISTRY, SYNC0, COMPOSITOR, SHM, WM_BASE, SEAT, DDM,
	OUTPUT, SYNC2, SURFACE, XDG_SURFACE, TOPLEVEL, KEYBOARD, DATA_DEVICE,
	FIRST_DRAW = 100, FIRST_SOURCE = 1000
};

/* The globals bound: interface, object id, highest version wanted, and
 * whether the fixture needs it. */
static const struct {
	const char	*iface;
	uint32_t	 id, ver;
	int		 need;
} glob[] = {
	{ "wl_compositor", COMPOSITOR, 4, 1 },
	{ "wl_shm", SHM, 1, 1 },
	{ "xdg_wm_base", WM_BASE, 1, 1 },
	{ "wl_seat", SEAT, 1, 0 },
	{ "wl_data_device_manager", DDM, 1, 0 },
	{ "wl_output", OUTPUT, 2, 0 },
};
#define NGLOB	(sizeof(glob) / sizeof(glob[0]))
/* Indices into glob[]. */
enum { G_COMPOSITOR, G_SHM, G_WM_BASE, G_SEAT, G_DDM, G_OUTPUT };

/* Top-left, top-right, bottom-left, bottom-right; test-wlandr's host
 * checks the same values. */
static const uint32_t quad[4] = { 0xff2040, 0x20ff40, 0x4020ff, 0xc0c0c0 };

static int sock;
static uint32_t msg[64];
static int nmsg;
static uint32_t gname[NGLOB], gver[NGLOB];
static uint32_t next_draw = FIRST_DRAW, next_source = FIRST_SOURCE;
/* The frame's size (surface coordinates) and scale; the callback of the
 * last frame drawn. */
static int width = W, height = H, scale = 1;
static uint32_t frame_sync;
/* The data source holding the selection (0: none of ours), its text, and
 * the selection's offer being read. A new selection cancels ours before
 * it is offered, so one offered while we own it is our own. */
static uint32_t owner, offer;
static char clip[64];
/* Fds received (SCM_RIGHTS), in order, for the events that carry one. */
static int fds[16], nfds;

static void __attribute__((noreturn))
die(int code, const char *what)
{
	printf("wlfixture: %s\n", what);
	exit(code);
}

static int
pop_fd(void)
{
	int fd;

	if (nfds == 0)
		die(4, "an event without its fd");
	fd = fds[0];
	memmove(fds, fds + 1, --nfds * sizeof(fds[0]));
	return (fd);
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
	uint32_t *px, pool, buffer;
	int fd, bw = width * scale, bh = height * scale;
	size_t size = (size_t)bw * bh * 4;

	if (next_draw + 3 > FIRST_SOURCE)
		die(4, "too many frames");
	pool = next_draw++;
	buffer = next_draw++;
	frame_sync = next_draw++;
	fd = memfd_create("wlfixture", MFD_CLOEXEC);
	if (fd < 0 || ftruncate(fd, size))
		die(4, "memfd");
	px = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	if (px == MAP_FAILED)
		die(4, "mmap");
	for (int y = 0; y < bh; y++)
		for (int x = 0; x < bw; x++)
			px[y * bw + x] = quad[(y >= bh / 2) * 2 + (x >= bw / 2)];
	munmap(px, size);
	begin(SHM, 0);			/* wl_shm.create_pool */
	put(pool);
	put(size);
	send_fd(fd);
	close(fd);
	begin(pool, 0);			/* wl_shm_pool.create_buffer */
	put(buffer);
	put(0);
	put(bw);
	put(bh);
	put(bw * 4);
	put(1);				/* WL_SHM_FORMAT_XRGB8888 */
	send_msg();
	begin(pool, 1);			/* wl_shm_pool.destroy */
	send_msg();
	begin(SURFACE, 1);		/* wl_surface.attach */
	put(buffer);
	put(0);
	put(0);
	send_msg();
	if (scale > 1) {
		begin(SURFACE, 8);	/* wl_surface.set_buffer_scale */
		put(scale);
		send_msg();
	}
	begin(SURFACE, 2);		/* wl_surface.damage */
	put(0);
	put(0);
	put(width);
	put(height);
	send_msg();
	begin(SURFACE, 6);		/* wl_surface.commit */
	send_msg();
	begin(DISPLAY, 0);		/* wl_display.sync */
	put(frame_sync);
	send_msg();
}

/* Makes text the selection (the key press serial gives the right to). */
static void
copy(const char *what, uint32_t serial)
{
	uint32_t src = next_source++;

	snprintf(clip, sizeof(clip), "wlfixture-%s-%d", what, (int)getpid());
	begin(DDM, 0);			/* create_data_source */
	put(src);
	send_msg();
	begin(src, 0);			/* wl_data_source.offer */
	put_str(TEXT);
	send_msg();
	begin(src, 0);
	put_str("text/plain");
	send_msg();
	begin(DATA_DEVICE, 1);		/* set_selection */
	put(src);
	put(serial);
	send_msg();
	owner = src;
	printf("wlfixture: copy %s\n", clip);
}

/* Reads the selection's text (up to 127 bytes) and prints it. */
static void
paste(void)
{
	struct pollfd pf;
	char t[128];
	size_t got = 0;
	ssize_t r;
	int p[2];

	if (pipe2(p, O_CLOEXEC))
		die(4, "pipe");
	begin(offer, 1);		/* wl_data_offer.receive */
	put_str(TEXT);
	send_fd(p[1]);
	close(p[1]);
	begin(offer, 2);		/* wl_data_offer.destroy */
	send_msg();
	offer = 0;
	pf.fd = p[0];
	pf.events = POLLIN;
	while (got < sizeof(t) - 1 && poll(&pf, 1, 5000) > 0 &&
	    (r = read(p[0], t + got, sizeof(t) - 1 - got)) > 0)
		got += r;
	close(p[0]);
	for (size_t i = 0; i < got; i++)
		if (t[i] < ' ' || t[i] > '~')
			t[i] = '?';
	t[got] = '\0';
	printf("wlfixture: pasted %s\n", t);
}

static int64_t
now_ms(void)
{
	struct timespec ts;

	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ((int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000);
}

int
main(int argc, char **argv)
{
	struct sockaddr_un sun = { .sun_family = AF_UNIX };
	char cbuf[CMSG_SPACE(sizeof(fds))];
	uint32_t buf[1024];
	const char *dir = getenv("XDG_RUNTIME_DIR");
	const char *name = getenv("WAYLAND_DISPLAY");
	struct pollfd pf;
	size_t have = 0;
	ssize_t n;
	int64_t late = 0;
	uint32_t late_serial = 0;
	int drawn = 0, kbd = 0, cw = 0, ch = 0;

	setvbuf(stdout, NULL, _IONBF, 0);
	/* A reader of our selection that hangs up early. */
	signal(SIGPIPE, SIG_IGN);
	alarm(argc > 1 ? atoi(argv[1]) : 300);
	if (name == NULL || *name == '\0')
		name = "wayland-0";
	if (*name != '/' && dir == NULL)
		die(2, "no XDG_RUNTIME_DIR");
	if ((size_t)(*name == '/' ?
	    snprintf(sun.sun_path, sizeof(sun.sun_path), "%s", name) :
	    snprintf(sun.sun_path, sizeof(sun.sun_path), "%s/%s", dir, name)) >=
	    sizeof(sun.sun_path))
		die(2, "the socket's path is too long");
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
		struct iovec iov = { (char *)buf + have, sizeof(buf) - have };
		struct msghdr mh = { .msg_iov = &iov, .msg_iovlen = 1,
		    .msg_control = cbuf, .msg_controllen = sizeof(cbuf) };
		struct cmsghdr *c;

		/* The late copy (key d) is due: the fixture copies unasked. */
		int64_t t = now_ms();

		pf.fd = sock;
		pf.events = POLLIN;
		if (poll(&pf, 1, late ? (int)(late > t ? late - t : 0) : -1) == 0) {
			copy("late", late_serial);
			late = 0;
			continue;
		}
		n = recvmsg(sock, &mh, MSG_CMSG_CLOEXEC);
		if (n <= 0)
			die(3, n < 0 ? "disconnected (recv)" : "disconnected");
		for (c = CMSG_FIRSTHDR(&mh); c; c = CMSG_NXTHDR(&mh, c)) {
			if (c->cmsg_level != SOL_SOCKET ||
			    c->cmsg_type != SCM_RIGHTS)
				continue;
			for (size_t k = 0; k < (c->cmsg_len - CMSG_LEN(0)) /
			    sizeof(int); k++) {
				if (nfds == (int)(sizeof(fds) / sizeof(fds[0])))
					die(4, "too many fds");
				memcpy(&fds[nfds++], CMSG_DATA(c) + k * sizeof(int),
				    sizeof(int));
			}
		}
		if (mh.msg_flags & MSG_CTRUNC)
			die(4, "fds lost (MSG_CTRUNC)");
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
				if (i >= nw)
					die(4, "malformed global");
				for (size_t k = 0; k < NGLOB; k++)
					if (!strcmp(iface, glob[k].iface)) {
						gname[k] = g;
						gver[k] = a[i];
					}
			} else if (id == SYNC0 && op == 0) {	/* done */
				for (size_t k = 0; k < NGLOB; k++) {
					if (!gname[k]) {
						if (!glob[k].need)
							continue;
						printf("wlfixture: no %s\n",
						    glob[k].iface);
						return (4);
					}
					if (gver[k] > glob[k].ver)
						gver[k] = glob[k].ver;
					begin(REGISTRY, 0);	/* bind */
					put(gname[k]);
					put_str(glob[k].iface);
					put(gver[k]);
					put(glob[k].id);
					send_msg();
				}
				if (gname[G_SEAT] && gname[G_DDM]) {
					begin(DDM, 1);	/* get_data_device */
					put(DATA_DEVICE);
					put(SEAT);
					send_msg();
				}
				/* The output's scale arrives before SYNC2's done. */
				begin(DISPLAY, 0);
				put(SYNC2);
				send_msg();
			} else if (id == OUTPUT && op == 3 && nw >= 1) {	/* scale */
				/* set_buffer_scale needs wl_compositor 3. */
				if (gver[G_COMPOSITOR] >= 3 && (int)a[0] >= 1 &&
				    (int)a[0] <= 4)
					scale = a[0];
			} else if (id == SYNC2 && op == 0) {	/* done */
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
			} else if (id == WM_BASE && op == 0 && nw >= 1) {	/* ping */
				begin(WM_BASE, 3);	/* pong */
				put(a[0]);
				send_msg();
			} else if (id == TOPLEVEL && op == 0 && nw >= 2) {
				/* configure: the size asked for (0: ours) */
				cw = (int)a[0] > 0 && (int)a[0] * scale <= MAXPX ?
				    (int)a[0] : W;
				ch = (int)a[1] > 0 && (int)a[1] * scale <= MAXPX ?
				    (int)a[1] : H;
			} else if (id == XDG_SURFACE && op == 0 && nw >= 1) {
				/* configure */
				begin(XDG_SURFACE, 4);	/* ack_configure */
				put(a[0]);
				send_msg();
				if (!drawn || (cw && (cw != width || ch != height))) {
					if (cw) {
						width = cw;
						height = ch;
					}
					draw();
					drawn = 1;
				} else {
					begin(SURFACE, 6);
					send_msg();
				}
			} else if (id == frame_sync && op == 0) {
				printf("wlfixture: shown %dx%d scale %d\n", width,
				    height, scale);
			} else if (id == TOPLEVEL && op == 1) {	/* close */
				printf("wlfixture: closed\n");
				return (0);
			} else if (id == SEAT && op == 0 && nw >= 1) {
				/* capabilities: a keyboard */
				if ((a[0] & 2) && !kbd) {
					begin(SEAT, 1);	/* get_keyboard */
					put(KEYBOARD);
					send_msg();
					kbd = 1;
				}
			} else if (id == KEYBOARD && op == 0) {	/* keymap */
				close(pop_fd());
			} else if (id == KEYBOARD && op == 3 && nw >= 4) {	/* key */
				if (a[3] == 1) {	/* pressed */
					printf("wlfixture: key %u\n", a[2]);
					if (a[2] == KEY_C && gname[G_DDM])
						copy("copy", a[0]);
					else if (a[2] == KEY_D && gname[G_DDM]) {
						late = now_ms() + 2000;
						late_serial = a[0];
					}
				}
			} else if (id == DATA_DEVICE && op == 5 && nw >= 1) {
				/* selection: read it unless it is ours */
				offer = a[0];
				if (offer && !owner)
					paste();
			} else if (id >= FIRST_SOURCE && id < next_source &&
			    op == 1) {	/* wl_data_source.send */
				int fd = pop_fd();

				if (write(fd, clip, strlen(clip)) < 0)
					printf("wlfixture: send: %s\n",
					    strerror(errno));
				close(fd);
				printf("wlfixture: sent %s\n", clip);
			} else if (id >= FIRST_SOURCE && id < next_source &&
			    op == 2) {	/* wl_data_source.cancelled */
				begin(id, 1);	/* destroy */
				send_msg();
				if (id == owner)
					owner = 0;
			}
			have -= size;
			memmove(buf, (char *)buf + size, have);
		}
	}
}
