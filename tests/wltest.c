/*-
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 *
 * What the Wayland relay (wlandr, PLAN.md section 3.13, part W0) needs
 * from the kernel, for scripts/test-wlprereq.sh (the host side is
 * tests/wlprereq-host.ts):
 *   wltest all ECHO REFUSED HUP   every check below; ECHO, REFUSED and
 *                                 HUP are host vsock ports: an echo
 *                                 listener, none, and one that writes
 *                                 "bye" and closes
 *   wltest isopen FD1 FD2         exit 0 if FD1 is closed and FD2 open
 *                                 (the exec half of the cloexec check)
 * Each check prints "wltest: PASS <name>" or "wltest: FAIL <name>: ...";
 * the run ends with "wltest: done, <n> failed".
 */

#include <sys/param.h>
#include <sys/event.h>
#include <sys/eventfd.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/procctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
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

#define	SZ1		(64 * 1024)	/* a pool as first sent */
#define	SZ2		(256 * 1024)	/* the pool grown */
#define	HALF		(SZ1 / 2)
#define	PAGE		4096
#define	MIB		(1024 * 1024)
#define	SOCKPATH	"/tmp/wltest.sock"
#define	LOCKPATH	"/tmp/wltest.lock"

#define	REQUIRE(cond, what) do {					\
	if (!(cond)) {							\
		bad(__func__, (what));					\
		return (-1);						\
	}								\
} while (0)

static const char *progname;
static volatile sig_atomic_t sigpipes;

static void
bad(const char *check, const char *what)
{

	printf("wltest: FAIL %s: %s (errno %d, %s)\n", check, what, errno,
	    strerror(errno));
}

/* A byte of a sequence without short periods, so misplaced data shows. */
static uint8_t
pattern(size_t i, uint32_t seed)
{
	uint32_t x;

	x = (uint32_t)i * 2654435761u + seed * 0x9e3779b9u;
	x ^= x >> 15;
	x *= 2246822519u;
	return ((uint8_t)(x >> 13));
}

static void
fill(uint8_t *p, size_t off, size_t len, uint32_t seed)
{
	size_t i;

	for (i = off; i < off + len; i++)
		p[i] = pattern(i, seed);
}

static int
same(const uint8_t *p, size_t off, size_t len, uint32_t seed)
{
	size_t i;

	for (i = off; i < off + len; i++)
		if (p[i] != pattern(i, seed))
			return (0);
	return (1);
}

static int
put(int s, char c)
{

	return (write(s, &c, 1) == 1 ? 0 : -1);
}

/* Read one byte from s; 0 if it is `want`. */
static int
get(int s, char want)
{
	char c;

	return (read(s, &c, 1) == 1 && c == want ? 0 : -1);
}

static int
send_fd(int s, int fd)
{
	union {
		struct cmsghdr	h;
		char		buf[CMSG_SPACE(sizeof(int))];
	} c;
	struct msghdr m;
	struct iovec iov;
	char b;

	b = 'F';
	iov.iov_base = &b;
	iov.iov_len = 1;
	memset(&m, 0, sizeof(m));
	memset(&c, 0, sizeof(c));
	m.msg_iov = &iov;
	m.msg_iovlen = 1;
	m.msg_control = c.buf;
	m.msg_controllen = sizeof(c.buf);
	c.h.cmsg_len = CMSG_LEN(sizeof(int));
	c.h.cmsg_level = SOL_SOCKET;
	c.h.cmsg_type = SCM_RIGHTS;
	memcpy(CMSG_DATA(&c.h), &fd, sizeof(int));
	return (sendmsg(s, &m, 0) == 1 ? 0 : -1);
}

/* Receive one descriptor sent by send_fd(); -1 on any mismatch. */
static int
recv_fd(int s, int flags)
{
	union {
		struct cmsghdr	h;
		char		buf[CMSG_SPACE(sizeof(int))];
	} c;
	struct cmsghdr *h;
	struct msghdr m;
	struct iovec iov;
	int fd;
	char b;

	iov.iov_base = &b;
	iov.iov_len = 1;
	memset(&m, 0, sizeof(m));
	m.msg_iov = &iov;
	m.msg_iovlen = 1;
	m.msg_control = c.buf;
	m.msg_controllen = sizeof(c.buf);
	if (recvmsg(s, &m, flags) != 1 || b != 'F')
		return (-1);
	h = CMSG_FIRSTHDR(&m);
	if (h == NULL || h->cmsg_level != SOL_SOCKET ||
	    h->cmsg_type != SCM_RIGHTS || h->cmsg_len != CMSG_LEN(sizeof(int)))
		return (-1);
	memcpy(&fd, CMSG_DATA(h), sizeof(int));
	return (fd);
}

static int
waitok(pid_t pid)
{
	int status;

	return (waitpid(pid, &status, 0) == pid && WIFEXITED(status) &&
	    WEXITSTATUS(status) == 0 ? 0 : -1);
}

/* The events poll(2) reports for one descriptor; POLLNVAL if it fails. */
static int
pollone(int fd, short events, int ms)
{
	struct pollfd p;

	p.fd = fd;
	p.events = events;
	p.revents = 0;
	if (poll(&p, 1, ms) < 0)
		return (POLLNVAL);
	return (p.revents);
}

static int
mk_memfd(void)
{

	return (memfd_create("wltest", MFD_CLOEXEC | MFD_ALLOW_SEALING));
}

static int
mk_shm_anon(void)
{

	return (shm_open(SHM_ANON, O_RDWR, 0600));
}

/*
 * The receiving side of shared(): map the pool shared and private, write
 * through both, then check the sender's writes after it grew the pool.
 */
static int
shared_child(int s)
{
	struct stat st;
	uint8_t *p, *q, *r;
	int fd;

	fd = recv_fd(s, MSG_CMSG_CLOEXEC);
	REQUIRE(fd >= 0, "child: receive the descriptor");
	REQUIRE(fstat(fd, &st) == 0 && st.st_size == SZ1, "child: size");
	p = mmap(NULL, SZ1, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	q = mmap(NULL, SZ1, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
	REQUIRE(p != MAP_FAILED && q != MAP_FAILED, "child: mmap");
	REQUIRE(same(p, 0, HALF, 1), "child: the sender's write, shared");
	REQUIRE(same(q, 0, HALF, 1), "child: the sender's write, private");
	fill(p, HALF, HALF, 2);
	fill(q, 0, PAGE, 3);
	REQUIRE(put(s, 'B') == 0 && get(s, 'G') == 0, "child: sync");
	/* The sender rewrote [0, HALF) and grew the pool to SZ2. */
	REQUIRE(same(p, 0, HALF, 4), "child: the sender's second write");
	REQUIRE(same(q, 0, PAGE, 3),
	    "child: the private copy saw the sender's write");
	REQUIRE(fstat(fd, &st) == 0 && st.st_size == SZ2,
	    "child: size after the grow");
	/* Mapped again read-only, as the relay maps a client's pool. */
	r = mmap(NULL, SZ2, PROT_READ, MAP_SHARED, fd, 0);
	REQUIRE(r != MAP_FAILED, "child: read-only mmap of the grown pool");
	REQUIRE(same(r, 0, HALF, 4) && same(r, HALF, HALF, 2) &&
	    same(r, SZ1, SZ2 - SZ1, 5), "child: the grown pool's contents");
	return (put(s, 'D'));
}

/*
 * A pool created after the fork, passed by SCM_RIGHTS and mapped
 * MAP_SHARED on both sides; writes cross both ways, also after the sender
 * grows it, and a MAP_PRIVATE page the receiver wrote stays its own.
 */
static int
shared(const char *name, int (*mk)(void))
{
	uint8_t *p;
	pid_t pid;
	int fd, sv[2];

	REQUIRE(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) == 0, name);
	fflush(stdout);
	if ((pid = fork()) == 0) {
		close(sv[0]);
		_exit(shared_child(sv[1]) == 0 ? 0 : 1);
	}
	REQUIRE(pid > 0, "fork");
	close(sv[1]);
	fd = mk();
	REQUIRE(fd >= 0, name);
	REQUIRE(ftruncate(fd, SZ1) == 0, "ftruncate");
	p = mmap(NULL, SZ1, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	REQUIRE(p != MAP_FAILED, "mmap");
	fill(p, 0, HALF, 1);
	REQUIRE(send_fd(sv[0], fd) == 0, "send the descriptor");
	REQUIRE(get(sv[0], 'B') == 0, "sync with the child");
	REQUIRE(same(p, HALF, HALF, 2), "the child's write is not seen");
	REQUIRE(same(p, 0, HALF, 1), "the child's private write is seen");
	REQUIRE(ftruncate(fd, SZ2) == 0, "ftruncate to grow");
	REQUIRE(munmap(p, SZ1) == 0, "munmap");
	p = mmap(NULL, SZ2, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	REQUIRE(p != MAP_FAILED, "mmap of the grown pool");
	REQUIRE(same(p, HALF, HALF, 2), "the grown pool lost the child's write");
	fill(p, 0, HALF, 4);
	fill(p, SZ1, SZ2 - SZ1, 5);
	REQUIRE(put(sv[0], 'G') == 0 && get(sv[0], 'D') == 0,
	    "the child failed");
	REQUIRE(waitok(pid) == 0, "the child's exit status");
	munmap(p, SZ2);
	close(fd);
	close(sv[0]);
	return (0);
}

static int
shm_memfd(void)
{

	return (shared("memfd_create", mk_memfd));
}

static int
shm_anon(void)
{

	return (shared("shm_open(SHM_ANON)", mk_shm_anon));
}

/* A keymap's memfd: sealed against writes, still mappable read-only. */
static int
seals(void)
{
	uint8_t buf[8192], *p;
	int fd, want;

	fd = memfd_create("wltest-keymap", MFD_CLOEXEC | MFD_ALLOW_SEALING);
	REQUIRE(fd >= 0, "memfd_create");
	fill(buf, 0, sizeof(buf), 6);
	REQUIRE(write(fd, buf, sizeof(buf)) == sizeof(buf), "write");
	want = F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE;
	REQUIRE(fcntl(fd, F_ADD_SEALS, want) == 0, "F_ADD_SEALS");
	REQUIRE(fcntl(fd, F_GET_SEALS) == want, "F_GET_SEALS");
	p = mmap(NULL, sizeof(buf), PROT_READ, MAP_SHARED, fd, 0);
	REQUIRE(p != MAP_FAILED, "read-only mmap of a sealed memfd");
	REQUIRE(same(p, 0, sizeof(buf), 6), "the sealed contents");
	REQUIRE(pwrite(fd, buf, 1, 0) == -1 && errno == EPERM,
	    "write to a sealed memfd is not EPERM");
	/* EACCES, not Linux's EPERM: the seal takes write out of maxprot. */
	REQUIRE(mmap(NULL, sizeof(buf), PROT_READ | PROT_WRITE, MAP_SHARED,
	    fd, 0) == MAP_FAILED && errno == EACCES,
	    "writable shared mmap of a sealed memfd is not EACCES");
	REQUIRE(ftruncate(fd, 2 * sizeof(buf)) == -1 && errno == EPERM,
	    "growing a sealed memfd is not EPERM");
	munmap(p, sizeof(buf));
	close(fd);
	return (0);
}

static void *
waker(void *arg)
{
	uint64_t one;

	one = 1;
	usleep(100 * 1000);
	if (write((int)(intptr_t)arg, &one, sizeof(one)) != sizeof(one))
		printf("wltest: waker: write: %s\n", strerror(errno));
	return (NULL);
}

/* An eventfd beside a unix socket and a pipe in one poll. */
static int
eventfd_poll(void)
{
	struct pollfd pfd[3];
	pthread_t t;
	uint64_t v;
	int efd, i, n, pp[2], sv[2];

	efd = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
	REQUIRE(efd >= 0, "eventfd");
	REQUIRE(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) == 0,
	    "socketpair");
	REQUIRE(pipe2(pp, O_CLOEXEC) == 0, "pipe2");
	pfd[0].fd = efd;
	pfd[1].fd = sv[0];
	pfd[2].fd = pp[0];
	for (i = 0; i < 3; i++)
		pfd[i].events = POLLIN;
	REQUIRE(poll(pfd, 3, 200) == 0, "poll did not time out");
	REQUIRE(pthread_create(&t, NULL, waker, (void *)(intptr_t)efd) == 0,
	    "pthread_create");
	n = poll(pfd, 3, 5000);
	pthread_join(t, NULL);
	REQUIRE(n == 1 && pfd[0].revents == POLLIN &&
	    pfd[1].revents == 0 && pfd[2].revents == 0,
	    "the eventfd write did not wake poll alone");
	REQUIRE(read(efd, &v, sizeof(v)) == sizeof(v) && v == 1,
	    "eventfd read");
	REQUIRE(read(efd, &v, sizeof(v)) == -1 && errno == EAGAIN,
	    "eventfd read when empty is not EAGAIN");
	REQUIRE(put(sv[1], 'x') == 0 && put(pp[1], 'x') == 0, "write");
	REQUIRE(poll(pfd, 3, 5000) == 2 && pfd[0].revents == 0 &&
	    pfd[1].revents == POLLIN && pfd[2].revents == POLLIN,
	    "socket and pipe data do not wake poll");
	close(efd);
	close(sv[0]);
	close(sv[1]);
	close(pp[0]);
	close(pp[1]);
	return (0);
}

/* A non-blocking vsock connect to the host; the socket or -1. */
static int
vconnect(uint32_t port, int *err)
{
	struct sockaddr_vm a;
	socklen_t len;
	int s, r;

	s = socket(AF_VSOCK, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
	if (s < 0)
		return (-1);
	memset(&a, 0, sizeof(a));
	a.svm_len = sizeof(a);
	a.svm_family = AF_VSOCK;
	a.svm_cid = VMADDR_CID_HOST;
	a.svm_port = port;
	*err = 0;
	if (connect(s, (struct sockaddr *)&a, sizeof(a)) != 0) {
		if (errno != EINPROGRESS) {
			*err = errno;
			return (s);
		}
		r = pollone(s, POLLOUT, 10000);
		if ((r & (POLLOUT | POLLERR | POLLHUP)) == 0) {
			close(s);
			errno = ETIMEDOUT;
			return (-1);
		}
	}
	len = sizeof(*err);
	if (getsockopt(s, SOL_SOCKET, SO_ERROR, err, &len) != 0) {
		close(s);
		return (-1);
	}
	return (s);
}

/*
 * The relay's link: 1 MiB echoed by a host listener through a
 * non-blocking vsock socket polled beside an eventfd and a unix socket,
 * which wake the same poll halfway; the end is POLLHUP, then EOF.
 */
static int
vsock_echo(uint32_t port)
{
	struct pollfd pfd[3];
	uint8_t *in, *out;
	uint64_t v;
	size_t got, sent;
	ssize_t n;
	int efd, err, ev, poked, s, sv[2], un;
	char c;

	s = vconnect(port, &err);
	REQUIRE(s >= 0, "connect to the host listener");
	errno = err;
	REQUIRE(err == 0, "SO_ERROR after connect");
	efd = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
	REQUIRE(efd >= 0, "eventfd");
	REQUIRE(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, sv) == 0,
	    "socketpair");
	in = malloc(MIB);
	out = malloc(MIB);
	REQUIRE(in != NULL && out != NULL, "malloc");
	fill(out, 0, MIB, 7);
	got = sent = 0;
	ev = un = poked = 0;
	pfd[1].fd = efd;
	pfd[2].fd = sv[0];
	pfd[1].events = pfd[2].events = POLLIN;
	while (got < MIB) {
		pfd[0].fd = s;
		pfd[0].events = POLLIN | (sent < MIB ? POLLOUT : 0);
		REQUIRE(poll(pfd, 3, 30000) > 0, "poll timed out mid-echo");
		REQUIRE((pfd[0].revents & (POLLERR | POLLNVAL)) == 0,
		    "POLLERR on the vsock socket");
		if (pfd[1].revents & POLLIN) {
			REQUIRE(read(efd, &v, sizeof(v)) == sizeof(v), "eventfd");
			ev++;
		}
		if (pfd[2].revents & POLLIN) {
			REQUIRE(read(sv[0], &c, 1) == 1, "unix read");
			un++;
		}
		if (pfd[0].revents & POLLOUT) {
			n = write(s, out + sent, MIN(65536, MIB - sent));
			REQUIRE(n > 0 || errno == EAGAIN, "vsock write");
			if (n > 0)
				sent += n;
			if (sent == MIB)
				REQUIRE(shutdown(s, SHUT_WR) == 0, "shutdown");
		}
		if (pfd[0].revents & (POLLIN | POLLHUP)) {
			n = read(s, in + got, MIB - got);
			REQUIRE(n != 0, "EOF before the whole echo");
			REQUIRE(n > 0 || errno == EAGAIN, "vsock read");
			if (n > 0)
				got += n;
		}
		if (!poked && sent >= MIB / 2) {
			v = 1;
			REQUIRE(write(efd, &v, sizeof(v)) == sizeof(v) &&
			    put(sv[1], 'x') == 0, "poke");
			poked = 1;
		}
	}
	REQUIRE(memcmp(in, out, MIB) == 0, "the echo differs");
	REQUIRE(pollone(s, POLLIN, 10000) & POLLHUP, "no POLLHUP at the end");
	REQUIRE(read(s, &c, 1) == 0, "no EOF at the end");
	REQUIRE(ev == 1 && un == 1, "the eventfd or unix socket wake-up");
	free(in);
	free(out);
	close(s);
	close(efd);
	close(sv[0]);
	close(sv[1]);
	return (0);
}

/* No host listener: the non-blocking connect ends in ECONNREFUSED. */
static int
vsock_refused(uint32_t port)
{
	int err, s;

	s = vconnect(port, &err);
	REQUIRE(s >= 0, "socket or poll");
	errno = err;
	REQUIRE(err == ECONNREFUSED, "the connect is not ECONNREFUSED");
	close(s);
	return (0);
}

/*
 * The page goes away: the host writes "bye" and closes. The relay sees
 * POLLIN, the data, then POLLHUP and EOF; a write fails with EPIPE.
 */
static int
vsock_hangup(uint32_t port)
{
	char buf[8];
	size_t got;
	ssize_t n;
	int err, s;

	s = vconnect(port, &err);
	REQUIRE(s >= 0, "connect to the host listener");
	errno = err;
	REQUIRE(err == 0, "SO_ERROR after connect");
	for (got = 0; got < 3; got += n) {
		REQUIRE(pollone(s, POLLIN, 10000) & POLLIN, "no POLLIN");
		n = read(s, buf + got, sizeof(buf) - got);
		REQUIRE(n > 0, "read");
	}
	REQUIRE(got == 3 && memcmp(buf, "bye", 3) == 0, "not bye");
	REQUIRE(pollone(s, POLLIN, 10000) & POLLHUP, "no POLLHUP");
	REQUIRE(read(s, buf, 1) == 0, "no EOF");
	REQUIRE(send(s, "x", 1, MSG_NOSIGNAL) == -1 && errno == EPIPE,
	    "a write after the host closed is not EPIPE");
	close(s);
	return (0);
}

/*
 * The relay's listening socket: poll shows a connection, accept4 gives
 * the flags asked for, and a client's exit is POLLHUP and EOF.
 */
static int
unix_listen(void)
{
	struct sockaddr_un a;
	pid_t pid;
	int c, l, r;
	char buf[2];

	memset(&a, 0, sizeof(a));
	a.sun_len = sizeof(a);
	a.sun_family = AF_UNIX;
	strlcpy(a.sun_path, SOCKPATH, sizeof(a.sun_path));
	unlink(SOCKPATH);
	l = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
	REQUIRE(l >= 0, "socket");
	REQUIRE(bind(l, (struct sockaddr *)&a, sizeof(a)) == 0, "bind");
	REQUIRE(listen(l, 8) == 0, "listen");
	REQUIRE(pollone(l, POLLIN, 100) == 0, "a listener with no client polls");
	fflush(stdout);
	if ((pid = fork()) == 0) {
		c = socket(AF_UNIX, SOCK_STREAM, 0);
		if (c < 0 || connect(c, (struct sockaddr *)&a, sizeof(a)) != 0 ||
		    write(c, "hi", 2) != 2)
			_exit(1);
		_exit(0);
	}
	REQUIRE(pid > 0, "fork");
	REQUIRE(pollone(l, POLLIN, 10000) & POLLIN, "no POLLIN on the listener");
	c = accept4(l, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
	REQUIRE(c >= 0, "accept4");
	REQUIRE(fcntl(c, F_GETFD) == FD_CLOEXEC &&
	    (fcntl(c, F_GETFL) & O_NONBLOCK) != 0, "accept4's flags");
	REQUIRE(waitok(pid) == 0, "the client failed");
	r = pollone(c, POLLIN, 10000);
	REQUIRE((r & POLLIN) && (r & POLLHUP), "no POLLIN|POLLHUP after exit");
	REQUIRE(read(c, buf, 2) == 2 && memcmp(buf, "hi", 2) == 0, "read");
	REQUIRE(read(c, buf, 1) == 0, "no EOF");
	close(c);
	close(l);
	unlink(SOCKPATH);
	return (0);
}

/* A pipe's ends after the other closes: POLLHUP for both. */
static int
pipe_hangup(void)
{
	int pp[2];
	char c;

	REQUIRE(pipe2(pp, O_CLOEXEC) == 0, "pipe2");
	close(pp[1]);
	REQUIRE(pollone(pp[0], POLLIN, 1000) & POLLHUP,
	    "reader: no POLLHUP after the writer closed");
	REQUIRE(read(pp[0], &c, 1) == 0, "reader: no EOF");
	close(pp[0]);
	REQUIRE(pipe2(pp, O_CLOEXEC) == 0, "pipe2");
	close(pp[0]);
	REQUIRE(pollone(pp[1], POLLOUT, 1000) & (POLLHUP | POLLERR),
	    "writer: no POLLHUP after the reader closed");
	close(pp[1]);
	return (0);
}

/*
 * The clipboard writer without pwritev2(RWF_NOWAIT): on a blocking pipe,
 * poll for POLLOUT and write at most PIPE_BUF, which the pipe takes
 * whole, so the writer never blocks (alarm() catches it if it does).
 * fstat tells a pipe, as F_GETPIPE_SZ does on Linux.
 */
static int
pipe_fill(int pp[2])
{
	char buf[PIPE_BUF];
	struct stat st;
	size_t total;
	ssize_t n;

	REQUIRE((fcntl(pp[1], F_GETFL) & O_NONBLOCK) == 0, "blocking pipe");
	REQUIRE(fstat(pp[1], &st) == 0 && S_ISFIFO(st.st_mode), "fstat");
	memset(buf, 'p', sizeof(buf));
	for (total = 0; total < MIB; total += PIPE_BUF) {
		if (pollone(pp[1], POLLOUT, 0) == 0)
			break;
		REQUIRE(write(pp[1], buf, PIPE_BUF) == PIPE_BUF,
		    "a write after POLLOUT was short or blocked");
	}
	REQUIRE(total > 0 && total < MIB, "POLLOUT never ended");
	/*
	 * A write without POLLOUT may still fit, as the pipe grows its
	 * buffer; fill it to its largest, then a stalled reader means no
	 * POLLOUT, and a blocking write here would block.
	 */
	REQUIRE(fcntl(pp[1], F_SETFL, O_NONBLOCK) == 0, "F_SETFL");
	for (n = PIPE_BUF; total < MIB && n == PIPE_BUF; total += n)
		n = write(pp[1], buf, PIPE_BUF);
	REQUIRE(n == -1 && errno == EAGAIN, "the pipe never filled");
	REQUIRE(fcntl(pp[1], F_SETFL, 0) == 0, "F_SETFL");
	REQUIRE(pollone(pp[1], POLLOUT, 200) == 0, "POLLOUT on a full pipe");
	REQUIRE(read(pp[0], buf, PIPE_BUF) == PIPE_BUF, "read");
	REQUIRE(pollone(pp[1], POLLOUT, 1000) & POLLOUT,
	    "no POLLOUT after the reader took PIPE_BUF");
	REQUIRE(write(pp[1], buf, PIPE_BUF) == PIPE_BUF,
	    "a write after POLLOUT was short or blocked");
	return (0);
}

static void
on_sigalrm(int sig __unused)
{
}

/*
 * The clipboard writer without pwritev2(RWF_NOWAIT): on a blocking pipe,
 * poll for POLLOUT and write at most PIPE_BUF, which the pipe takes
 * whole, so the writer never blocks; a write that does is ended by
 * SIGALRM with EINTR. fstat tells a pipe, as F_GETPIPE_SZ does on Linux.
 */
static int
pipe_writer(void)
{
	struct sigaction sa, old;
	int pp[2], r;

	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_sigalrm;	/* no SA_RESTART */
	sigemptyset(&sa.sa_mask);
	REQUIRE(sigaction(SIGALRM, &sa, &old) == 0, "sigaction");
	REQUIRE(pipe2(pp, O_CLOEXEC) == 0, "pipe2");
	alarm(30);
	r = pipe_fill(pp);
	alarm(0);
	sigaction(SIGALRM, &old, NULL);
	close(pp[0]);
	close(pp[1]);
	return (r);
}

static void
on_sigpipe(int sig __unused)
{

	sigpipes++;
}

/* A write to a closed peer: SIGPIPE, unless MSG_NOSIGNAL. */
static int
nosignal(void)
{
	struct sigaction sa, old;
	int sv[2];

	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_sigpipe;
	sigemptyset(&sa.sa_mask);
	REQUIRE(sigaction(SIGPIPE, &sa, &old) == 0, "sigaction");
	REQUIRE(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) == 0,
	    "socketpair");
	close(sv[1]);
	sigpipes = 0;
	REQUIRE(send(sv[0], "x", 1, MSG_NOSIGNAL) == -1 && errno == EPIPE,
	    "send(MSG_NOSIGNAL) to a closed peer is not EPIPE");
	REQUIRE(sigpipes == 0, "SIGPIPE despite MSG_NOSIGNAL");
	REQUIRE(write(sv[0], "x", 1) == -1 && errno == EPIPE,
	    "write to a closed peer is not EPIPE");
	REQUIRE(sigpipes == 1, "no SIGPIPE without MSG_NOSIGNAL");
	REQUIRE(sigaction(SIGPIPE, &old, NULL) == 0, "sigaction");
	close(sv[0]);
	return (0);
}

/* MSG_CMSG_CLOEXEC marks a received descriptor close-on-exec. */
static int
cmsg_cloexec(void)
{
	int a, b, pp[2], sv[2];

	REQUIRE(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) == 0,
	    "socketpair");
	REQUIRE(fcntl(sv[0], F_GETFD) == FD_CLOEXEC, "SOCK_CLOEXEC");
	REQUIRE(pipe(pp) == 0, "pipe");
	REQUIRE(send_fd(sv[0], pp[0]) == 0 && send_fd(sv[0], pp[0]) == 0,
	    "send");
	a = recv_fd(sv[1], MSG_CMSG_CLOEXEC);
	b = recv_fd(sv[1], 0);
	REQUIRE(a >= 0 && b >= 0, "receive");
	REQUIRE(fcntl(a, F_GETFD) == FD_CLOEXEC,
	    "MSG_CMSG_CLOEXEC did not set FD_CLOEXEC");
	REQUIRE(fcntl(b, F_GETFD) == 0, "FD_CLOEXEC without MSG_CMSG_CLOEXEC");
	close(a);
	close(b);
	close(pp[0]);
	close(pp[1]);
	close(sv[0]);
	close(sv[1]);
	return (0);
}

/* O_NONBLOCK and FD_CLOEXEC by fcntl; exec closes only the latter. */
static int
fcntl_flags(void)
{
	char a1[16], a2[16];
	pid_t pid;
	int pp[2];

	REQUIRE(pipe2(pp, O_CLOEXEC | O_NONBLOCK) == 0, "pipe2");
	REQUIRE(fcntl(pp[1], F_GETFD) == FD_CLOEXEC &&
	    (fcntl(pp[1], F_GETFL) & O_NONBLOCK) != 0, "pipe2's flags");
	close(pp[0]);
	close(pp[1]);
	REQUIRE(pipe(pp) == 0, "pipe");
	REQUIRE(fcntl(pp[0], F_GETFD) == 0 &&
	    (fcntl(pp[0], F_GETFL) & O_NONBLOCK) == 0, "a new pipe's flags");
	REQUIRE(fcntl(pp[0], F_SETFL, fcntl(pp[0], F_GETFL) | O_NONBLOCK) == 0,
	    "F_SETFL");
	REQUIRE(fcntl(pp[0], F_GETFL) & O_NONBLOCK, "O_NONBLOCK not set");
	REQUIRE(read(pp[0], a1, 1) == -1 && errno == EAGAIN,
	    "a non-blocking read is not EAGAIN");
	REQUIRE(fcntl(pp[0], F_SETFD, FD_CLOEXEC) == 0, "F_SETFD");
	REQUIRE(fcntl(pp[0], F_GETFD) == FD_CLOEXEC, "FD_CLOEXEC not set");
	snprintf(a1, sizeof(a1), "%d", pp[0]);
	snprintf(a2, sizeof(a2), "%d", pp[1]);
	fflush(stdout);
	if ((pid = fork()) == 0) {
		execl(progname, progname, "isopen", a1, a2, (char *)NULL);
		_exit(2);
	}
	REQUIRE(pid > 0, "fork");
	REQUIRE(waitok(pid) == 0, "exec kept the FD_CLOEXEC descriptor "
	    "or closed the other");
	close(pp[0]);
	close(pp[1]);
	return (0);
}

/* flock: a second open file is refused the lock until it is released. */
static int
flock_lock(void)
{
	pid_t pid;
	int fd, fd2, sv[2];

	REQUIRE(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) == 0,
	    "socketpair");
	fd = open(LOCKPATH, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
	REQUIRE(fd >= 0, "open");
	REQUIRE(flock(fd, LOCK_EX | LOCK_NB) == 0, "flock");
	fflush(stdout);
	if ((pid = fork()) == 0) {
		close(sv[0]);
		fd2 = open(LOCKPATH, O_RDWR | O_CLOEXEC);
		if (fd2 < 0 || flock(fd2, LOCK_EX | LOCK_NB) == 0 ||
		    errno != EWOULDBLOCK)
			_exit(1);
		if (put(sv[1], 'W') != 0 || get(sv[1], 'U') != 0)
			_exit(1);
		_exit(flock(fd2, LOCK_EX | LOCK_NB) == 0 ? 0 : 1);
	}
	REQUIRE(pid > 0, "fork");
	close(sv[1]);
	REQUIRE(get(sv[0], 'W') == 0, "the second lock was not refused");
	REQUIRE(flock(fd, LOCK_UN) == 0, "unlock");
	REQUIRE(put(sv[0], 'U') == 0, "sync");
	REQUIRE(waitok(pid) == 0, "the lock was not free after release");
	close(fd);
	close(sv[0]);
	unlink(LOCKPATH);
	return (0);
}

/*
 * A grandchild B whose parent A exits. With PROC_PDEATHSIG_CTL it gets
 * the signal; without, it lives on. We are the reaper, so B is ours to
 * wait for; EVFILT_PROC and kill(pid, 0) tell whether it lives.
 */
static int
deathsig_one(int withsig)
{
	struct kevent ke;
	struct timespec ts;
	pid_t a, b;
	int kq, n, sig, st, sv[2];
	char c;

	REQUIRE(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) == 0,
	    "socketpair");
	fflush(stdout);
	if ((a = fork()) == 0) {
		close(sv[0]);
		if ((b = fork()) == 0) {
			sig = SIGUSR2;
			b = getpid();
			if (withsig && procctl(P_PID, 0, PROC_PDEATHSIG_CTL,
			    &sig) != 0)
				b = -1;
			if (write(sv[1], &b, sizeof(b)) != sizeof(b) || b < 0)
				_exit(1);
			for (;;)
				pause();
		}
		/* A failed fork is reported as B's failure is. */
		if (b < 0)
			(void)write(sv[1], &b, sizeof(b));
		(void)read(sv[1], &c, 1);
		_exit(0);
	}
	REQUIRE(a > 0, "fork");
	close(sv[1]);
	if (read(sv[0], &b, sizeof(b)) != sizeof(b))
		b = -1;
	if (b < 0) {
		(void)put(sv[0], 'X');
		(void)waitok(a);
		REQUIRE(0, "the grandchild's fork or PROC_PDEATHSIG_CTL");
	}
	REQUIRE(kill(b, 0) == 0, "kill(pid, 0) on a live process");
	kq = kqueue();
	REQUIRE(kq >= 0, "kqueue");
	EV_SET(&ke, b, EVFILT_PROC, EV_ADD, NOTE_EXIT, 0, NULL);
	REQUIRE(kevent(kq, &ke, 1, NULL, 0, NULL) == 0, "EVFILT_PROC");
	REQUIRE(put(sv[0], 'X') == 0 && waitok(a) == 0, "the parent's exit");
	ts.tv_sec = withsig ? 10 : 0;
	ts.tv_nsec = withsig ? 0 : 500 * 1000 * 1000;
	n = kevent(kq, NULL, 0, &ke, 1, &ts);
	if (withsig) {
		st = (int)ke.data;
		if (n != 1) {
			kill(b, SIGKILL);
			waitpid(b, NULL, 0);
		}
		REQUIRE(n == 1 && (ke.fflags & NOTE_EXIT) &&
		    WIFSIGNALED(st) && WTERMSIG(st) == SIGUSR2,
		    "no NOTE_EXIT by SIGUSR2 after the parent exited");
	} else {
		REQUIRE(n == 0, "exited without PROC_PDEATHSIG_CTL");
		REQUIRE(kill(b, 0) == 0, "kill(pid, 0) on an orphan");
		REQUIRE(kill(b, SIGKILL) == 0, "kill");
	}
	REQUIRE(waitpid(b, &st, 0) == b && WIFSIGNALED(st) &&
	    WTERMSIG(st) == (withsig ? SIGUSR2 : SIGKILL),
	    "the reaper's wait for the grandchild");
	REQUIRE(kill(b, 0) == -1 && errno == ESRCH, "kill(pid, 0) after exit");
	close(kq);
	close(sv[0]);
	return (0);
}

static int
deathsig(void)
{
	int r;

	REQUIRE(procctl(P_PID, getpid(), PROC_REAP_ACQUIRE, NULL) == 0,
	    "PROC_REAP_ACQUIRE");
	r = deathsig_one(1);
	if (r == 0)
		r = deathsig_one(0);
	procctl(P_PID, getpid(), PROC_REAP_RELEASE, NULL);
	return (r);
}

static int
isopen(const char *s1, const char *s2)
{

	return (fcntl(atoi(s1), F_GETFD) == -1 && errno == EBADF &&
	    fcntl(atoi(s2), F_GETFD) != -1 ? 0 : 1);
}

int
main(int argc, char **argv)
{
	static const struct {
		const char	*name;
		int		(*fn)(void);
	} local[] = {
		{ "memfd shared mapping", shm_memfd },
		{ "SHM_ANON shared mapping", shm_anon },
		{ "seals", seals },
		{ "eventfd poll", eventfd_poll },
		{ "unix listener", unix_listen },
		{ "pipe hangup", pipe_hangup },
		{ "pipe writer", pipe_writer },
		{ "MSG_NOSIGNAL", nosignal },
		{ "MSG_CMSG_CLOEXEC", cmsg_cloexec },
		{ "fcntl flags", fcntl_flags },
		{ "flock", flock_lock },
		{ "PROC_PDEATHSIG_CTL", deathsig },
	};
	/* In the order of the ports on the command line. */
	static const struct {
		const char	*name;
		int		(*fn)(uint32_t);
	} vsock[] = {
		{ "vsock echo", vsock_echo },
		{ "vsock refused", vsock_refused },
		{ "vsock hangup", vsock_hangup },
	};
	size_t i;
	int failed, r;

	progname = argv[0];
	setvbuf(stdout, NULL, _IOLBF, 0);
	if (argc == 4 && strcmp(argv[1], "isopen") == 0)
		return (isopen(argv[2], argv[3]));
	if (argc != 5 || strcmp(argv[1], "all") != 0) {
		fprintf(stderr, "usage: wltest all ECHO REFUSED HUP\n"
		    "       wltest isopen FD1 FD2\n");
		return (2);
	}
	failed = 0;
	for (i = 0; i < nitems(local); i++) {
		r = local[i].fn();
		if (r == 0)
			printf("wltest: PASS %s\n", local[i].name);
		failed += r != 0;
	}
	for (i = 0; i < nitems(vsock); i++) {
		r = vsock[i].fn(strtoul(argv[2 + i], NULL, 10));
		if (r == 0)
			printf("wltest: PASS %s\n", vsock[i].name);
		failed += r != 0;
	}
	printf("wltest: done, %d failed\n", failed);
	return (failed != 0);
}
