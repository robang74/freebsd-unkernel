/*-
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 *
 * The Phase 2 exit test (PLAN.md): the process, memory, signal and thread
 * services FreeBSD/arm64 user space needs from the wasm kernel, checked
 * from a static FreeBSD/arm64 program on kwemu. Each test prints "ok" or
 * "FAIL" lines; the last line is "fbtest: N failure(s)" and the exit
 * status is 0 only if N is 0.
 *
 *   fbtest [test ...]       run all tests, or the named ones
 *
 * Built by scripts/mktests.sh against a sysroot from base.txz; mkroot.sh
 * puts it at /root/fbtest.
 */

#include <sys/param.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <sys/wait.h>

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <setjmp.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>

static int failures;
static const char *cur;
static char self[PATH_MAX];

#define	CHECK(cond) do {						\
	if (!(cond)) {							\
		printf("FAIL %s: %s (line %d, errno %d)\n", cur, #cond,	\
		    __LINE__, errno);					\
		failures++;						\
	}								\
} while (0)

static long
elapsed_ms(const struct timespec *a)
{
	struct timespec b;

	clock_gettime(CLOCK_MONOTONIC, &b);
	return ((b.tv_sec - a->tv_sec) * 1000 +
	    (b.tv_nsec - a->tv_nsec) / 1000000);
}

/* A child that dies of a signal must not try to write a core file. */
static void
no_core(void)
{
	struct rlimit rl = { 0, 0 };

	setrlimit(RLIMIT_CORE, &rl);
}

/* Wait for pid and return its status, or -1. */
static int
reap(pid_t pid)
{
	int st = -1;

	if (waitpid(pid, &st, 0) != pid)
		return (-1);
	return (st);
}

static bool
exited(int st, int code)
{
	return (st != -1 && WIFEXITED(st) && WEXITSTATUS(st) == code);
}

/*
 * Faults. expect_fault() touches addr (a read, or a write of 1) with a
 * SIGSEGV/SIGBUS handler in place and returns the signal (0 if there was
 * no fault); the code and address are in fault_code and fault_addr.
 */
static sigjmp_buf fault_jb;
static volatile int fault_code;
static void *volatile fault_addr;

static void
on_fault(int sig, siginfo_t *si, void *uc __unused)
{
	fault_code = si->si_code;
	fault_addr = si->si_addr;
	siglongjmp(fault_jb, sig);
}

static int
expect_fault(void *addr, bool write)
{
	struct sigaction sa, osegv, obus;
	volatile int sink __unused;
	int sig;

	memset(&sa, 0, sizeof(sa));
	sa.sa_sigaction = on_fault;
	sa.sa_flags = SA_SIGINFO;
	sigaction(SIGSEGV, &sa, &osegv);
	sigaction(SIGBUS, &sa, &obus);
	fault_code = 0;
	fault_addr = NULL;
	sig = sigsetjmp(fault_jb, 1);
	if (sig == 0) {
		if (write)
			*(volatile char *)addr = 1;
		else
			sink = *(volatile char *)addr;
	}
	sigaction(SIGSEGV, &osegv, NULL);
	sigaction(SIGBUS, &obus, NULL);
	return (sig);
}

static void catch(int, int);

/* fork, exit codes, wait, many children, getppid. */
static void
t_fork(void)
{
	uint64_t seen;
	pid_t pid, parent;
	int i, st, n;

	parent = getpid();
	pid = fork();
	if (pid == 0)
		_exit(getppid() == parent ? 42 : 1);
	CHECK(pid > 0);
	CHECK(exited(reap(pid), 42));

	n = 0;
	for (i = 0; i < 32; i++) {
		pid = fork();
		if (pid == 0)
			_exit(i);
		if (pid > 0)
			n++;
	}
	CHECK(n == 32);
	seen = 0;
	for (i = 0; i < n; i++) {
		st = -1;
		if (wait(&st) > 0 && WIFEXITED(st))
			seen |= 1ULL << WEXITSTATUS(st);
	}
	CHECK(seen == 0xffffffffULL);
	CHECK(wait(&st) == -1 && errno == ECHILD);

	/* vfork: the parent resumes after the child exits or execs. */
	pid = vfork();
	if (pid == 0)
		_exit(9);
	CHECK(exited(reap(pid), 9));
	pid = vfork();
	if (pid == 0) {
		char *env[] = { "FBTEST=exec", NULL };

		execle(self, self, "--exec-child", "hello", (char *)NULL, env);
		_exit(127);
	}
	CHECK(exited(reap(pid), 7));
}

/*
 * exec: argv and environment, the exit status, close-on-exec, and the
 * signal state an image inherits (mask and ignored signals kept, caught
 * signals reset to the default).
 */
static void
t_exec(void)
{
	char fdkeep[16], fdclose[16];
	sigset_t set, old;
	int keep, cloexec;
	pid_t pid;

	pid = fork();
	if (pid == 0) {
		char *args[] = { self, "--exec-child", "hello", NULL };
		char *env[] = { "FBTEST=exec", NULL };

		execve(self, args, env);
		_exit(127);
	}
	CHECK(exited(reap(pid), 7));

	pid = fork();
	if (pid == 0) {
		execl("/nonexistent", "x", (char *)NULL);
		_exit(errno == ENOENT ? 3 : 4);
	}
	CHECK(exited(reap(pid), 3));

	keep = open("/rescue/rescue", O_RDONLY);
	cloexec = open("/rescue/rescue", O_RDONLY | O_CLOEXEC);
	CHECK(keep >= 0 && cloexec >= 0);
	snprintf(fdkeep, sizeof(fdkeep), "%d", keep);
	snprintf(fdclose, sizeof(fdclose), "%d", cloexec);
	sigemptyset(&set);
	sigaddset(&set, SIGUSR2);
	sigprocmask(SIG_BLOCK, &set, &old);
	signal(SIGINT, SIG_IGN);
	catch(SIGUSR1, 0);		/* caught: exec resets it */
	pid = fork();
	if (pid == 0) {
		execl(self, self, "--exec-state", fdkeep, fdclose,
		    (char *)NULL);
		_exit(127);
	}
	CHECK(exited(reap(pid), 0));
	sigprocmask(SIG_SETMASK, &old, NULL);
	signal(SIGINT, SIG_DFL);
	signal(SIGUSR1, SIG_DFL);
	close(keep);
	close(cloexec);
}

static int
exec_child(int argc, char **argv)
{
	const char *e = getenv("FBTEST");

	return (argc == 3 && strcmp(argv[2], "hello") == 0 && e != NULL &&
	    strcmp(e, "exec") == 0 ? 7 : 1);
}

/* The other half of t_exec's inherited-state check; 0 if all hold. */
static int
exec_state(int argc, char **argv)
{
	struct sigaction sa;
	sigset_t cur_set;
	int bad = 0;

	if (argc != 4)
		return (100);
	if (fcntl(atoi(argv[2]), F_GETFD) == -1)
		bad |= 1;		/* an inherited fd was closed */
	if (fcntl(atoi(argv[3]), F_GETFD) != -1 || errno != EBADF)
		bad |= 2;		/* a close-on-exec fd survived */
	sigprocmask(SIG_SETMASK, NULL, &cur_set);
	if (!sigismember(&cur_set, SIGUSR2))
		bad |= 4;		/* the mask was not inherited */
	sigaction(SIGINT, NULL, &sa);
	if (sa.sa_handler != SIG_IGN)
		bad |= 8;		/* an ignored signal is not ignored */
	sigaction(SIGUSR1, NULL, &sa);
	if (sa.sa_handler != SIG_DFL)
		bad |= 16;		/* a caught signal was not reset */
	return (bad);
}

/* A megabyte through a pipe to a child and its checksum back; poll. */
static void
t_pipe(void)
{
	int down[2], up[2];
	uint32_t sum, csum;
	char buf[4096];
	ssize_t n;
	pid_t pid;
	int i, j;

	CHECK(pipe(down) == 0 && pipe(up) == 0);
	pid = fork();
	if (pid == 0) {
		close(down[1]);
		close(up[0]);
		csum = 0;
		while ((n = read(down[0], buf, sizeof(buf))) > 0)
			for (i = 0; i < n; i++)
				csum = csum * 31 + (uint8_t)buf[i];
		write(up[1], &csum, sizeof(csum));
		_exit(n == 0 ? 0 : 1);
	}
	close(down[0]);
	close(up[1]);
	sum = 0;
	for (j = 0; j < 256; j++) {
		for (i = 0; i < (int)sizeof(buf); i++) {
			buf[i] = (char)(i * 7 + j);
			sum = sum * 31 + (uint8_t)buf[i];
		}
		CHECK(write(down[1], buf, sizeof(buf)) == sizeof(buf));
	}
	close(down[1]);
	CHECK(read(up[0], &csum, sizeof(csum)) == sizeof(csum));
	CHECK(csum == sum);
	CHECK(exited(reap(pid), 0));
	close(up[0]);

	CHECK(pipe(down) == 0);
	struct pollfd p = { .fd = down[0], .events = POLLIN };
	CHECK(poll(&p, 1, 0) == 0);
	CHECK(write(down[1], "x", 1) == 1);
	CHECK(poll(&p, 1, 1000) == 1 && (p.revents & POLLIN));
	close(down[1]);
	CHECK(read(down[0], buf, sizeof(buf)) == 1);
	CHECK(read(down[0], buf, sizeof(buf)) == 0);
	close(down[0]);
}

static volatile sig_atomic_t got_sig;
static volatile int got_code;
static volatile pid_t got_pid;

static void
on_sig(int sig, siginfo_t *si, void *uc __unused)
{
	got_sig = sig;
	got_code = si->si_code;
	got_pid = si->si_pid;
}

static void
catch(int sig, int flags)
{
	struct sigaction sa;

	memset(&sa, 0, sizeof(sa));
	sa.sa_sigaction = on_sig;
	sa.sa_flags = SA_SIGINFO | flags;
	sigaction(sig, &sa, NULL);
}

/*
 * The signal frame and sigreturn. fp_probe() loads distinct patterns into
 * both halves of v0-v15 and sets FPCR.RMode, then sends itself SIGUSR1
 * from the same asm block, so the values are live in registers when the
 * signal arrives. The handler checks that the frame (the arm64 mcontext)
 * holds them, clobbers every FP register and FPCR, and changes the saved
 * x0; after sigreturn the asm reads back what the frame restored.
 */
#define	FPCR_RMODE_PINF	(1UL << 22)

struct fp_out {
	uint64_t q[16][2];
	uint64_t fpcr;
	long x0;
};

static volatile int frame_ok;

static uint64_t
fp_pattern(int reg, int half)
{
	return (0x0101010101010101ULL * (uint64_t)(reg + 1) + (uint64_t)half);
}

static void
on_frame(int sig __unused, siginfo_t *si __unused, void *ucv)
{
	ucontext_t *uc = ucv;
	mcontext_t *mc = &uc->uc_mcontext;
	int i, ok = 1;

	for (i = 0; i < 16; i++) {
		__uint128_t q = mc->mc_fpregs.fp_q[i];

		if ((uint64_t)q != fp_pattern(i, 0) ||
		    (uint64_t)(q >> 64) != fp_pattern(i, 1))
			ok = 0;
	}
	if ((mc->mc_fpregs.fp_cr & FPCR_RMODE_PINF) == 0)
		ok = 0;
	if (mc->mc_gpregs.gp_x[8] != SYS_kill)
		ok = 0;
	frame_ok = ok;
	/* Return 77 from kill() instead of 0. */
	mc->mc_gpregs.gp_x[0] = 77;
	__asm__ volatile(
	    "movi v0.16b, #0xee\n\tmovi v1.16b, #0xee\n\tmovi v2.16b, #0xee\n\t"
	    "movi v3.16b, #0xee\n\tmovi v4.16b, #0xee\n\tmovi v5.16b, #0xee\n\t"
	    "movi v6.16b, #0xee\n\tmovi v7.16b, #0xee\n\t"
	    "movi v16.16b, #0xee\n\tmovi v31.16b, #0xee\n\t"
	    "msr fpcr, xzr"
	    ::: "v0", "v1", "v2", "v3", "v4", "v5", "v6", "v7", "v16", "v31");
	/* The upper halves of v8-v15 are not callee-saved: clobber them. */
	__asm__ volatile(
	    "mov x9, #0xeeee\n\t"
	    "ins v8.d[1], x9\n\tins v9.d[1], x9\n\tins v10.d[1], x9\n\t"
	    "ins v11.d[1], x9\n\tins v12.d[1], x9\n\tins v13.d[1], x9\n\t"
	    "ins v14.d[1], x9\n\tins v15.d[1], x9"
	    ::: "x9", "v8", "v9", "v10", "v11", "v12", "v13", "v14", "v15");
}

#define	LOADQ(n)							\
	"ldr x9, [%[pat], #" #n "*16]\n\tfmov d" #n ", x9\n\t"		\
	"ldr x9, [%[pat], #" #n "*16+8]\n\tins v" #n ".d[1], x9\n\t"
#define	STOREQ(n)	"str q" #n ", [%[out], #" #n "*16]\n\t"

static void
fp_probe(struct fp_out *out, const uint64_t pat[16][2])
{
	register long x0 __asm__("x0") = getpid();
	register long x1 __asm__("x1") = SIGUSR1;
	register long x8 __asm__("x8") = SYS_kill;

	__asm__ volatile(
	    LOADQ(0) LOADQ(1) LOADQ(2) LOADQ(3) LOADQ(4) LOADQ(5) LOADQ(6)
	    LOADQ(7) LOADQ(8) LOADQ(9) LOADQ(10) LOADQ(11) LOADQ(12)
	    LOADQ(13) LOADQ(14) LOADQ(15)
	    "mrs x10, fpcr\n\t"
	    "orr x9, x10, #(1 << 22)\n\t"
	    "msr fpcr, x9\n\t"
	    "svc #0\n\t"
	    "mrs x9, fpcr\n\t"
	    "str x9, [%[out], #256]\n\t"
	    "msr fpcr, x10\n\t"
	    STOREQ(0) STOREQ(1) STOREQ(2) STOREQ(3) STOREQ(4) STOREQ(5)
	    STOREQ(6) STOREQ(7) STOREQ(8) STOREQ(9) STOREQ(10) STOREQ(11)
	    STOREQ(12) STOREQ(13) STOREQ(14) STOREQ(15)
	    : "+r"(x0), "+r"(x1)
	    : [pat] "r"(pat), [out] "r"(out), "r"(x8)
	    : "x9", "x10", "v0", "v1", "v2", "v3", "v4", "v5", "v6", "v7",
	      "v8", "v9", "v10", "v11", "v12", "v13", "v14", "v15", "cc",
	      "memory");
	out->x0 = x0;
}

static void
t_frame(void)
{
	static uint64_t pat[16][2];
	struct fp_out out;
	struct sigaction sa;
	int i, j, bad;

	for (i = 0; i < 16; i++)
		for (j = 0; j < 2; j++)
			pat[i][j] = fp_pattern(i, j);
	memset(&sa, 0, sizeof(sa));
	sa.sa_sigaction = on_frame;
	sa.sa_flags = SA_SIGINFO;
	sigaction(SIGUSR1, &sa, NULL);
	frame_ok = -1;
	memset(&out, 0, sizeof(out));
	fp_probe(&out, pat);
	signal(SIGUSR1, SIG_DFL);

	CHECK(frame_ok == 1);		/* the frame held the live state */
	CHECK(out.x0 == 77);		/* sigreturn took x0 from the frame */
	CHECK((out.fpcr & FPCR_RMODE_PINF) != 0);
	bad = 0;
	for (i = 0; i < 16; i++)
		for (j = 0; j < 2; j++)
			if (out.q[i][j] != pat[i][j])
				bad++;
	CHECK(bad == 0);		/* v0-v15 restored, both halves */
}

/* Handlers, siginfo, masks, faults, timers, EINTR, sigaltstack. */
static void
t_signal(void)
{
	struct itimerval it;
	struct timespec t0;
	sigset_t set, old;
	char *page, c;
	int fds[2], r;
	pid_t pid;

	catch(SIGUSR1, 0);
	got_sig = 0;
	CHECK(kill(getpid(), SIGUSR1) == 0);
	CHECK(got_sig == SIGUSR1);
	CHECK(got_code == SI_USER && got_pid == getpid());

	/* Blocked: pending until unblocked. */
	sigemptyset(&set);
	sigaddset(&set, SIGUSR1);
	CHECK(sigprocmask(SIG_BLOCK, &set, &old) == 0);
	got_sig = 0;
	CHECK(kill(getpid(), SIGUSR1) == 0);
	CHECK(got_sig == 0);
	CHECK(sigpending(&set) == 0 && sigismember(&set, SIGUSR1));
	CHECK(sigprocmask(SIG_SETMASK, &old, NULL) == 0);
	CHECK(got_sig == SIGUSR1);

	/* Faults: unmapped (MAPERR) and protection (ACCERR). */
	CHECK(expect_fault((void *)16, true) == SIGSEGV);
	CHECK(fault_code == SEGV_MAPERR && fault_addr == (void *)16);
	page = mmap(NULL, getpagesize(), PROT_READ, MAP_ANON | MAP_PRIVATE,
	    -1, 0);
	CHECK(page != MAP_FAILED);
	if (page != MAP_FAILED) {
		CHECK(expect_fault(page, true) == SIGSEGV);
		CHECK(fault_code == SEGV_ACCERR && fault_addr == page);
		munmap(page, getpagesize());
	}

	/* An interval timer interrupts sleep(). */
	catch(SIGALRM, 0);
	memset(&it, 0, sizeof(it));
	it.it_value.tv_usec = 200000;
	got_sig = 0;
	clock_gettime(CLOCK_MONOTONIC, &t0);
	CHECK(setitimer(ITIMER_REAL, &it, NULL) == 0);
	CHECK(sleep(5) > 0);
	CHECK(got_sig == SIGALRM && elapsed_ms(&t0) < 3000);

	/* A blocking read: EINTR without SA_RESTART, restarted with it. */
	CHECK(pipe(fds) == 0);
	got_sig = 0;
	CHECK(setitimer(ITIMER_REAL, &it, NULL) == 0);
	r = (int)read(fds[0], &c, 1);
	CHECK(r == -1 && errno == EINTR && got_sig == SIGALRM);
	catch(SIGALRM, SA_RESTART);
	pid = fork();
	if (pid == 0) {
		usleep(600000);
		write(fds[1], "r", 1);
		_exit(0);
	}
	got_sig = 0;
	CHECK(setitimer(ITIMER_REAL, &it, NULL) == 0);
	r = (int)read(fds[0], &c, 1);
	CHECK(r == 1 && c == 'r' && got_sig == SIGALRM);
	CHECK(exited(reap(pid), 0));
	close(fds[0]);
	close(fds[1]);
	signal(SIGALRM, SIG_DFL);

	/* A blocked child is woken and killed; the parent sees why. */
	pid = fork();
	if (pid == 0) {
		for (;;)
			pause();
	}
	usleep(100000);
	CHECK(kill(pid, SIGTERM) == 0);
	r = reap(pid);
	CHECK(r != -1 && WIFSIGNALED(r) && WTERMSIG(r) == SIGTERM);

	/* A fault without a handler kills. */
	pid = fork();
	if (pid == 0) {
		no_core();
		*(volatile int *)(uintptr_t)8 = 1;
		_exit(0);
	}
	r = reap(pid);
	CHECK(r != -1 && WIFSIGNALED(r) && WTERMSIG(r) == SIGSEGV);
}

static char *altstack;
static volatile uintptr_t handler_sp;

static void
on_alt(int sig __unused)
{
	volatile char here;

	handler_sp = (uintptr_t)&here;
}

/* sigaltstack: an SA_ONSTACK handler runs on the alternate stack. */
static void
t_altstack(void)
{
	struct sigaction sa;
	stack_t ss;
	size_t sz = 64 * 1024;

	altstack = malloc(sz);
	ss.ss_sp = altstack;
	ss.ss_size = sz;
	ss.ss_flags = 0;
	CHECK(sigaltstack(&ss, NULL) == 0);
	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_alt;
	sa.sa_flags = SA_ONSTACK;
	sigaction(SIGUSR1, &sa, NULL);
	handler_sp = 0;
	raise(SIGUSR1);
	CHECK(handler_sp >= (uintptr_t)altstack &&
	    handler_sp < (uintptr_t)altstack + sz);
	ss.ss_flags = SS_DISABLE;
	CHECK(sigaltstack(&ss, NULL) == 0);
	signal(SIGUSR1, SIG_DFL);
	free(altstack);
}

/* Anonymous, shared, file, fixed and protected mappings. */
static void
t_mmap(void)
{
	size_t len = 64 << 20, pg = getpagesize(), i, n;
	volatile int *shared;
	unsigned char *p;
	char *f, head[64];
	pid_t pid;
	int fd;

	/* Large anonymous: zero-filled; each page its own (no aliasing). */
	p = mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_ANON | MAP_PRIVATE,
	    -1, 0);
	CHECK(p != MAP_FAILED);
	if (p != MAP_FAILED) {
		for (i = 0, n = 0; i < len; i += pg)
			n += *(size_t *)(p + i) != 0;
		CHECK(n == 0);
		for (i = 0; i < len; i += pg)
			*(size_t *)(p + i) = i / pg + 1;
		for (i = 0, n = 0; i < len; i += pg)
			n += *(size_t *)(p + i) != i / pg + 1;
		CHECK(n == 0);
		CHECK(munmap(p, len) == 0);
		CHECK(expect_fault(p + len / 2, false) == SIGSEGV);
	}

	/* MAP_SHARED anonymous memory is shared with a child. */
	shared = mmap(NULL, pg, PROT_READ | PROT_WRITE, MAP_ANON | MAP_SHARED,
	    -1, 0);
	CHECK(shared != MAP_FAILED);
	if (shared != MAP_FAILED) {
		*shared = 1;
		pid = fork();
		if (pid == 0) {
			*shared = 2;
			_exit(0);
		}
		CHECK(exited(reap(pid), 0));
		CHECK(*shared == 2);
		munmap((void *)shared, pg);
	}

	/* A file on the tarfs root, paged in through the vnode pager. */
	fd = open("/rescue/rescue", O_RDONLY);
	CHECK(fd >= 0);
	f = mmap(NULL, 1 << 20, PROT_READ, MAP_SHARED, fd, 0);
	CHECK(f != MAP_FAILED);
	if (f != MAP_FAILED) {
		CHECK(memcmp(f, "\177ELF", 4) == 0);
		CHECK(pread(fd, head, sizeof(head), 512 * 1024) ==
		    sizeof(head));
		CHECK(memcmp(f + 512 * 1024, head, sizeof(head)) == 0);
		munmap(f, 1 << 20);
	}

	/* MAP_PRIVATE file mapping: writes stay in the process. */
	f = mmap(NULL, pg, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
	CHECK(f != MAP_FAILED);
	if (f != MAP_FAILED) {
		f[0] = 'Z';
		CHECK(f[0] == 'Z' && f[1] == 'E');
		CHECK(pread(fd, head, 4, 0) == 4 &&
		    memcmp(head, "\177ELF", 4) == 0);
		munmap(f, pg);
	}
	close(fd);

	/* MAP_FIXED over a mapping replaces it. */
	p = mmap(NULL, 2 * pg, PROT_READ | PROT_WRITE,
	    MAP_ANON | MAP_PRIVATE, -1, 0);
	CHECK(p != MAP_FAILED);
	if (p != MAP_FAILED) {
		p[0] = p[pg] = 9;
		CHECK(mmap(p, pg, PROT_READ | PROT_WRITE, MAP_ANON |
		    MAP_PRIVATE | MAP_FIXED, -1, 0) == p);
		CHECK(p[0] == 0 && p[pg] == 9);

		/* mprotect: read-only faults on write, then writable. */
		CHECK(mprotect(p, pg, PROT_READ) == 0);
		CHECK(expect_fault(p, true) == SIGSEGV);
		CHECK(fault_code == SEGV_ACCERR);
		CHECK(mprotect(p, pg, PROT_READ | PROT_WRITE) == 0);
		p[0] = 7;
		CHECK(p[0] == 7);
		munmap(p, 2 * pg);
	}
}

/* Copy-on-write in both orders, over many pages. */
static void
t_cow(void)
{
	static char data[16 * 4096];
	int fds[2], round;
	pid_t pid;
	char c;

	CHECK(pipe(fds) == 0);
	for (round = 0; round < 2; round++) {
		memset(data, 'a', sizeof(data));
		pid = fork();
		if (pid == 0) {
			int ok = data[0] == 'a' && data[sizeof(data) - 1] == 'a';

			if (round == 0) {
				/* The child writes first. */
				memset(data, 'c', sizeof(data));
				if (read(fds[0], &c, 1) != 1)
					ok = 0;
			} else {
				/* The parent writes first; the child still
				 * sees its own copy, then writes. */
				if (read(fds[0], &c, 1) != 1)
					ok = 0;
				ok = ok && data[5000] == 'a';
				memset(data, 'c', sizeof(data));
			}
			ok = ok && data[0] == 'c' && data[40000] == 'c';
			_exit(ok ? 0 : 1);
		}
		memset(data, 'p', sizeof(data));
		CHECK(write(fds[1], "g", 1) == 1);
		CHECK(exited(reap(pid), 0));
		CHECK(data[0] == 'p' && data[sizeof(data) - 1] == 'p');
	}
	close(fds[0]);
	close(fds[1]);
}

#define	NTHREADS	8
#define	NITER		20000

static pthread_mutex_t mtx = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static long counter;
static atomic_long acounter;
static atomic_int waited;
static int ready;
static _Thread_local int tls_value;

static void *
worker(void *arg)
{
	int id = (int)(intptr_t)arg, i;

	tls_value = id;
	pthread_mutex_lock(&mtx);
	while (!ready) {
		atomic_fetch_add(&waited, 1);
		pthread_cond_wait(&cv, &mtx);
	}
	pthread_mutex_unlock(&mtx);
	for (i = 0; i < NITER; i++) {
		pthread_mutex_lock(&mtx);
		counter++;
		/* Be preempted inside the lock now and then. */
		if (i % 997 == 0)
			sched_yield();
		pthread_mutex_unlock(&mtx);
		atomic_fetch_add(&acounter, 1);
	}
	return ((void *)(intptr_t)(tls_value == id ? id * 10 : -1));
}

static atomic_int armed;
static volatile sig_atomic_t thr_sig;
static volatile int sleep_err;

static void
on_thr_sig(int sig __unused)
{
	thr_sig = (sig_atomic_t)(tls_value + 1);
}

/*
 * SIGUSR2 is blocked in this thread except inside ppoll(), which unblocks
 * it atomically: a signal sent before the thread sleeps stays pending and
 * interrupts the sleep at once, so the test has no race.
 */
static void *
sleeper(void *arg __unused)
{
	struct timespec ts = { 10, 0 };
	sigset_t block, during;

	tls_value = 41;
	sigemptyset(&block);
	sigaddset(&block, SIGUSR2);
	pthread_sigmask(SIG_BLOCK, &block, &during);
	sigdelset(&during, SIGUSR2);
	atomic_store(&armed, 1);
	sleep_err = ppoll(NULL, 0, &ts, &during) == -1 ? errno : 0;
	return (NULL);
}

static void *
blocker(void *arg __unused)
{
	for (;;)
		pause();
}

static void *
exiter(void *arg __unused)
{
	usleep(50000);
	exit(5);
}

/* libthr: threads, locks, TLS, signals to a blocked thread, exit, fork. */
static void
t_thread(void)
{
	pthread_t t[NTHREADS], s;
	struct timespec t0;
	struct sigaction sa;
	void *ret;
	pid_t pid;
	int i;

	tls_value = 99;
	for (i = 0; i < NTHREADS; i++)
		CHECK(pthread_create(&t[i], NULL, worker,
		    (void *)(intptr_t)(i + 1)) == 0);
	/* Release them once all wait on the condition variable. */
	for (i = 0; i < 5000 && atomic_load(&waited) < NTHREADS; i++)
		usleep(1000);
	pthread_mutex_lock(&mtx);
	ready = 1;
	pthread_cond_broadcast(&cv);
	pthread_mutex_unlock(&mtx);
	for (i = 0; i < NTHREADS; i++) {
		CHECK(pthread_join(t[i], &ret) == 0);
		CHECK((intptr_t)ret == (i + 1) * 10);
	}
	CHECK(counter == (long)NTHREADS * NITER);
	CHECK(atomic_load(&acounter) == (long)NTHREADS * NITER);
	CHECK(atomic_load(&waited) >= NTHREADS);	/* all waited */
	CHECK(tls_value == 99);

	/* A signal to one thread, blocked in ppoll, runs there. */
	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_thr_sig;
	sigaction(SIGUSR2, &sa, NULL);
	CHECK(pthread_create(&s, NULL, sleeper, NULL) == 0);
	while (!atomic_load(&armed))
		usleep(1000);
	clock_gettime(CLOCK_MONOTONIC, &t0);
	CHECK(pthread_kill(s, SIGUSR2) == 0);
	CHECK(pthread_join(s, NULL) == 0);
	CHECK(thr_sig == 42 && sleep_err == EINTR);
	CHECK(elapsed_ms(&t0) < 5000);
	signal(SIGUSR2, SIG_DFL);

	/* exit() from a thread ends a process whose other threads block. */
	pid = fork();
	if (pid == 0) {
		pthread_t b;

		pthread_create(&b, NULL, blocker, NULL);
		pthread_create(&b, NULL, blocker, NULL);
		pthread_create(&b, NULL, exiter, NULL);
		for (;;)
			pause();
	}
	CHECK(exited(reap(pid), 5));

	/* fork() in a threaded process: the child has one thread. */
	CHECK(pthread_create(&s, NULL, blocker, NULL) == 0);
	pid = fork();
	if (pid == 0)
		_exit(6);
	CHECK(exited(reap(pid), 6));
}

static ucontext_t uc_main, uc_func;
static int uc_steps;

static void
uc_body(void)
{
	uc_steps++;
	swapcontext(&uc_func, &uc_main);
	uc_steps++;
}

/* getcontext/makecontext/swapcontext: the mcontext from user space. */
static void
t_context(void)
{
	static char stack[64 * 1024];

	CHECK(getcontext(&uc_func) == 0);
	uc_func.uc_stack.ss_sp = stack;
	uc_func.uc_stack.ss_size = sizeof(stack);
	uc_func.uc_link = &uc_main;
	makecontext(&uc_func, uc_body, 0);
	CHECK(swapcontext(&uc_main, &uc_func) == 0);
	CHECK(uc_steps == 1);
	CHECK(swapcontext(&uc_main, &uc_func) == 0);
	CHECK(uc_steps == 2);
}

/* Clocks, sleeps and the machine. */
static void
t_time(void)
{
	struct timespec a, d = { 0, 50 * 1000 * 1000 };
	char mach[32];
	size_t len;

	clock_gettime(CLOCK_MONOTONIC, &a);
	CHECK(nanosleep(&d, NULL) == 0);
	CHECK(elapsed_ms(&a) >= 50 && elapsed_ms(&a) < 2000);
	CHECK(clock_gettime(CLOCK_REALTIME, &a) == 0 && a.tv_sec > 1700000000);
	len = sizeof(mach);
	CHECK(sysctlbyname("hw.machine", mach, &len, NULL, 0) == 0 &&
	    strcmp(mach, "arm64") == 0);
}

static const struct {
	const char *name;
	void (*fn)(void);
} tests[] = {
	{ "fork", t_fork },
	{ "exec", t_exec },
	{ "pipe", t_pipe },
	{ "frame", t_frame },
	{ "signal", t_signal },
	{ "altstack", t_altstack },
	{ "mmap", t_mmap },
	{ "cow", t_cow },
	{ "thread", t_thread },
	{ "context", t_context },
	{ "time", t_time },
};

int
main(int argc, char **argv)
{
	size_t i;
	int f, j;

	if (argc > 1 && strcmp(argv[1], "--exec-child") == 0)
		return (exec_child(argc, argv));
	if (argc > 1 && strcmp(argv[1], "--exec-state") == 0)
		return (exec_state(argc, argv));
	if (realpath(argv[0], self) == NULL)
		strlcpy(self, "/root/fbtest", sizeof(self));
	setvbuf(stdout, NULL, _IONBF, 0);

	for (j = 1; j < argc; j++) {
		for (i = 0; i < nitems(tests); i++)
			if (strcmp(argv[j], tests[i].name) == 0)
				break;
		if (i == nitems(tests)) {
			fprintf(stderr, "fbtest: no test %s\n", argv[j]);
			return (2);
		}
	}
	for (i = 0; i < nitems(tests); i++) {
		bool run = argc == 1;

		for (j = 1; j < argc; j++)
			if (strcmp(argv[j], tests[i].name) == 0)
				run = true;
		if (!run)
			continue;
		cur = tests[i].name;
		f = failures;
		tests[i].fn();
		printf("%s %s\n", f == failures ? "ok  " : "FAIL", cur);
	}
	printf("fbtest: %d failure(s)\n", failures);
	return (failures == 0 ? 0 : 1);
}
