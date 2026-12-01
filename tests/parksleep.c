/*-
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 *
 * Timed sleeps across park-and-resume cycles (sysctl machdep.park, PLAN.md
 * section 3.12), for scripts/test-park-sleep.sh:
 *   parksleep CYCLES
 * Children sleep 3 s in nanosleep(), select(), pselect() and ppoll() with
 * a signal mask, poll(), kevent() (one with a timeout, one on a 3 s timer
 * it adds in the same call) and sigtimedwait(), and others wait in
 * sigsuspend() (also through syscall(2)) and sigwait() for a signal sent
 * after 3 s, while CYCLES cycles run. Every cycle must park all of them;
 * each call must end as it would have without the cycles, none with
 * EINTR, and no earlier than 3 s nor later than SLACK after. Then SIGALRM
 * with a handler, sent while a sleeper is parked, must still end its
 * nanosleep() with EINTR and the time remaining.
 * Prints "parksleep: <result>" lines, ending with PASS or FAIL.
 */

#include <sys/types.h>
#include <sys/event.h>
#include <sys/mman.h>
#include <sys/select.h>
#include <sys/syscall.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <sys/wait.h>

#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define	SLEEP_S		3
/* How late a call may end: cycles take about a millisecond each. */
#define	SLACK		0.25

enum { NANOSLEEP, SELECT, PSELECT, POLL, PPOLL, KEVENT, KEVENT_TIMER,
    SIGTIMEDWAIT, SIGSUSPEND, SIGSUSPEND_SYSCALL, SIGWAIT, NSLEEPERS };

static const char *names[NSLEEPERS] = { "nanosleep", "select", "pselect",
    "poll", "ppoll", "kevent", "kevent timer", "sigtimedwait",
    "sigsuspend", "syscall(SYS_sigsuspend)", "sigwait" };

/* The calls that a signal ends, sent after 3 s. */
#define	SIGNALLED(i)	((i) == SIGSUSPEND || (i) == SIGSUSPEND_SYSCALL || \
			    (i) == SIGWAIT)

/* What a child reports, in memory shared with the parent. */
struct result {
	volatile int	ready;
	volatile int	done;
	volatile int	ret;
	volatile int	err;
	volatile int	caught;		/* the handler ran before the return */
	volatile int	masked;		/* SIGUSR2 is blocked after the call */
	volatile int	sig;		/* the signal sigwait() took */
	volatile double	secs;
	volatile double	rmt;		/* nanosleep()'s time remaining */
};

static struct result *res;
static pid_t pids[NSLEEPERS + 1];
static int npids;
static volatile sig_atomic_t caught;

static void
stop_children(void)
{
	int i;

	for (i = 0; i < npids; i++)
		(void)kill(pids[i], SIGKILL);
	for (i = 0; i < npids; i++)
		(void)waitpid(pids[i], NULL, 0);
	npids = 0;
}

static void __dead2 __printflike(1, 2)
fail(const char *fmt, ...)
{
	va_list ap;

	printf("parksleep: FAIL: ");
	va_start(ap, fmt);
	vprintf(fmt, ap);
	va_end(ap);
	printf("\n");
	fflush(stdout);
	stop_children();
	exit(1);
}

static double
now(void)
{
	struct timespec ts;

	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (ts.tv_sec + ts.tv_nsec / 1e9);
}

/* Sleep ms milliseconds, whatever cuts the sleep short. */
static void
pause_ms(long ms)
{
	struct timespec ts;
	double end;

	end = now() + ms / 1e3;
	while (now() < end) {
		ts.tv_sec = ms / 1000;
		ts.tv_nsec = (ms % 1000) * 1000000;
		(void)nanosleep(&ts, NULL);
	}
}

static u_int
get_uint(const char *name)
{
	u_int v;
	size_t len;

	len = sizeof(v);
	if (sysctlbyname(name, &v, &len, NULL, 0) != 0)
		fail("sysctl %s: %s", name, strerror(errno));
	return (v);
}

/* Run one cycle and wait for its end; return its result, 0 or an errno. */
static int
cycle(char *blocker, size_t blen)
{
	u_int done, one;
	size_t len;
	int result;
	double deadline;

	done = get_uint("machdep.park.done");
	one = 1;
	if (sysctlbyname("machdep.park.request", NULL, NULL, &one,
	    sizeof(one)) != 0)
		fail("request a cycle: %s", strerror(errno));
	deadline = now() + 10;
	while (get_uint("machdep.park.done") == done) {
		if (now() > deadline)
			fail("no cycle ended in 10 s");
		pause_ms(1);
	}
	len = sizeof(result);
	if (sysctlbyname("machdep.park.result", &result, &len, NULL, 0) != 0)
		fail("sysctl machdep.park.result: %s", strerror(errno));
	len = blen;
	if (sysctlbyname("machdep.park.blocker", blocker, &len, NULL, 0) != 0)
		fail("sysctl machdep.park.blocker: %s", strerror(errno));
	return (result);
}

static void
handler(int sig __unused)
{
	caught = 1;
}

static void
catch(int sig)
{
	struct sigaction sa;

	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = handler;
	sa.sa_flags = SA_RESTART;
	sigemptyset(&sa.sa_mask);
	if (sigaction(sig, &sa, NULL) != 0)
		_exit(2);
}

/* Child: make call `which` and report how it ended. */
static void
sleeper(int which)
{
	struct result *r;
	struct timespec ts;
	struct timeval tv;
	struct kevent kev;
	struct pollfd pfd;
	sigset_t set, empty;
	double t0;
	int kq, sig;

	r = &res[which];
	ts.tv_sec = SLEEP_S;
	ts.tv_nsec = 0;
	tv.tv_sec = SLEEP_S;
	tv.tv_usec = 0;
	sigemptyset(&set);
	sigaddset(&set, SIGUSR2);
	sigemptyset(&empty);
	kq = kqueue();
	if (kq == -1)
		_exit(2);
	/* sigsuspend() waits for SIGUSR2, which is blocked outside it. */
	catch(SIGUSR2);
	if (sigprocmask(SIG_BLOCK, &set, NULL) != 0)
		_exit(2);
	r->ready = 1;
	t0 = now();
	errno = 0;
	switch (which) {
	case NANOSLEEP:
		r->ret = nanosleep(&ts, NULL);
		break;
	case SELECT:
		r->ret = select(0, NULL, NULL, NULL, &tv);
		break;
	case PSELECT:
		r->ret = pselect(0, NULL, NULL, NULL, &ts, &set);
		break;
	case POLL:
		r->ret = poll(NULL, 0, SLEEP_S * 1000);
		break;
	case PPOLL:
		/* A descriptor that never becomes ready: the empty kqueue. */
		pfd.fd = kq;
		pfd.events = POLLIN;
		r->ret = ppoll(&pfd, 1, &ts, &set);
		break;
	case KEVENT:
		r->ret = kevent(kq, NULL, 0, &kev, 1, &ts);
		break;
	case KEVENT_TIMER:
		/* A restart that applied the change again would reset it. */
		EV_SET(&kev, 1, EVFILT_TIMER, EV_ADD | EV_ONESHOT, 0,
		    SLEEP_S * 1000, NULL);
		r->ret = kevent(kq, &kev, 1, &kev, 1, NULL);
		break;
	case SIGTIMEDWAIT:
		r->ret = sigtimedwait(&set, NULL, &ts);
		break;
	case SIGSUSPEND:
		r->ret = sigsuspend(&empty);
		break;
	case SIGSUSPEND_SYSCALL:
		/* The number goes in x0, the mask pointer in x1. */
		r->ret = syscall(SYS_sigsuspend, &empty);
		break;
	case SIGWAIT:
		sig = 0;
		r->ret = sigwait(&set, &sig);
		r->sig = sig;
		break;
	}
	r->err = errno;
	r->secs = now() - t0;
	r->caught = caught;
	if (sigprocmask(SIG_BLOCK, NULL, &set) == 0)
		r->masked = sigismember(&set, SIGUSR2);
	r->done = 1;
	_exit(0);
}

static pid_t
start(int which)
{
	pid_t pid;

	pid = fork();
	if (pid == -1)
		fail("fork: %s", strerror(errno));
	if (pid == 0)
		sleeper(which);
	pids[npids++] = pid;
	return (pid);
}

/* Wait until every child of the first n has reported ready, then 100 ms. */
static void
await_ready(int first, int n)
{
	double deadline;
	int i;

	deadline = now() + 10;
	for (i = first; i < first + n; i++)
		while (!res[i].ready) {
			if (now() > deadline)
				fail("%s: the child did not start", names[i]);
			pause_ms(10);
		}
	/* Each is in its call by then. */
	pause_ms(100);
}

/* No sleeper has ended its call yet. */
static void
none_ended(void)
{
	int i;

	for (i = 0; i < NSLEEPERS; i++)
		if (res[i].done)
			fail("%s ended during the cycles (%.3f s): ret %d, %s",
			    names[i], res[i].secs, res[i].ret,
			    strerror(res[i].err));
}

/* The calls that a cycle cuts end as they would have, on time. */
static void
run_sleeps(int n)
{
	char blocker[128];
	struct result *r;
	double t0, last, want;
	int i, rv;

	memset(res, 0, sizeof(*res) * NSLEEPERS);
	for (i = 0; i < NSLEEPERS; i++)
		start(i);
	await_ready(0, NSLEEPERS);
	t0 = now();
	/* The cycles come in the first two seconds of the sleeps. */
	for (i = 1; i <= n; i++) {
		rv = cycle(blocker, sizeof(blocker));
		none_ended();
		if (rv != 0)
			fail("cycle %d: %s, blocked by %s", i, strerror(rv),
			    blocker);
		pause_ms(1800 / n);
	}
	last = now() - t0;
	if (last > SLEEP_S - 0.7)
		fail("%d cycles took %.2f s, too long to fall in the sleeps",
		    n, last);
	none_ended();
	/* sigsuspend() ends with this signal, sent once the others end. */
	while (now() - t0 < SLEEP_S - 0.1)
		pause_ms(10);
	for (i = 0; i < NSLEEPERS; i++)
		if (SIGNALLED(i) && kill(pids[i], SIGUSR2) != 0)
			fail("SIGUSR2: %s", strerror(errno));
	for (i = 0; i < npids; i++)
		if (waitpid(pids[i], NULL, 0) != pids[i])
			fail("waitpid: %s", strerror(errno));
	npids = 0;

	for (i = 0; i < NSLEEPERS; i++) {
		r = &res[i];
		if (!r->done)
			fail("%s: the child did not report", names[i]);
		switch (i) {
		case KEVENT_TIMER:
			rv = r->ret == 1;
			break;
		case SIGTIMEDWAIT:
			rv = r->ret == -1 && r->err == EAGAIN;
			break;
		case SIGSUSPEND:
		case SIGSUSPEND_SYSCALL:
			rv = r->ret == -1 && r->err == EINTR && r->caught &&
			    r->masked;
			break;
		case SIGWAIT:
			rv = r->ret == 0 && r->sig == SIGUSR2 && !r->caught &&
			    r->masked;
			break;
		case PSELECT:
		case PPOLL:
			rv = r->ret == 0 && r->masked;
			break;
		default:
			rv = r->ret == 0;
			break;
		}
		if (!rv)
			fail("%s: ret %d, %s, handler %d, SIGUSR2 blocked %d, "
			    "signal %d, after %.3f s", names[i], r->ret,
			    strerror(r->err), r->caught, r->masked, r->sig,
			    r->secs);
		/* A signalled call waits for the signal, a little earlier. */
		want = SIGNALLED(i) ? SLEEP_S - 0.1 - 0.1 : SLEEP_S;
		if (r->secs < want - 0.001 || r->secs > SLEEP_S + SLACK)
			fail("%s: ended after %.3f s, not in [%.3f, %.3f]",
			    names[i], r->secs, want, SLEEP_S + SLACK);
		printf("parksleep: %s ok: %.3f s\n", names[i], r->secs);
	}
	printf("parksleep: %d cycles during %d s sleeps ok (the last at "
	    "%.2f s)\n", n, SLEEP_S, last + 0.1);
}

/* Child: a 3 s nanosleep() with a SIGALRM handler and the alarm at 1 s. */
static void
alarmed(void)
{
	struct result *r;
	struct itimerval it;
	struct timespec ts, rmt;
	double t0;

	r = &res[0];
	catch(SIGALRM);
	memset(&it, 0, sizeof(it));
	it.it_value.tv_sec = 1;
	ts.tv_sec = SLEEP_S;
	ts.tv_nsec = 0;
	r->ready = 1;
	t0 = now();
	if (setitimer(ITIMER_REAL, &it, NULL) != 0)
		_exit(2);
	errno = 0;
	rmt.tv_sec = -1;
	rmt.tv_nsec = 0;
	r->ret = nanosleep(&ts, &rmt);
	r->err = errno;
	r->secs = now() - t0;
	r->caught = caught;
	r->rmt = rmt.tv_sec + rmt.tv_nsec / 1e9;
	r->done = 1;
	_exit(0);
}

/*
 * A signal with a handler that comes while the sleeper is parked ends the
 * call with EINTR, as it would have without the cycle. A stopped process
 * holds the cycle (it fails after 2 s, naming it) with the sleeper parked
 * across the alarm. The time remaining is what it was when the cycle cut
 * the sleep: no more than the request, and no less than the truth.
 */
static void
run_alarm(void)
{
	char blocker[128], want[64];
	struct result *r;
	pid_t pid;
	int rv, status;

	memset(res, 0, sizeof(*res));
	pid = fork();
	if (pid == -1)
		fail("fork: %s", strerror(errno));
	if (pid == 0) {
		for (;;)
			pause();
	}
	pids[npids++] = pid;
	if (kill(pid, SIGSTOP) != 0)
		fail("SIGSTOP: %s", strerror(errno));
	if (waitpid(pid, &status, WUNTRACED) != pid || !WIFSTOPPED(status))
		fail("the child did not stop");
	snprintf(want, sizeof(want), "parksleep[%d]:", pid);
	pid = fork();
	if (pid == -1)
		fail("fork: %s", strerror(errno));
	if (pid == 0)
		alarmed();
	pids[npids++] = pid;
	await_ready(0, 1);
	rv = cycle(blocker, sizeof(blocker));
	if (rv != EBUSY)
		fail("a cycle held by a stopped process: %s, not EBUSY",
		    rv == 0 ? "passed" : strerror(rv));
	/* Processes are listed newest first: the sleeper parked. */
	if (strncmp(blocker, want, strlen(want)) != 0)
		fail("the cycle was blocked by %s, not %s...", blocker, want);
	if (waitpid(pid, NULL, 0) != pid)
		fail("waitpid: %s", strerror(errno));
	r = &res[0];
	if (!r->done || r->ret != -1 || r->err != EINTR || !r->caught)
		fail("SIGALRM during a cycle: nanosleep ret %d, %s, handler "
		    "%d, after %.3f s", r->ret, strerror(r->err), r->caught,
		    r->secs);
	if (r->secs < 1 || r->secs > SLEEP_S - 0.2)
		fail("SIGALRM during a cycle: EINTR after %.3f s, not in "
		    "[1, %.1f]", r->secs, SLEEP_S - 0.2);
	if (r->rmt < SLEEP_S - r->secs || r->rmt > SLEEP_S)
		fail("SIGALRM during a cycle: %.3f s remaining after %.3f s",
		    r->rmt, r->secs);
	printf("parksleep: SIGALRM during a cycle gives EINTR ok: %.3f s, "
	    "%.3f s remaining\n", r->secs, r->rmt);
	stop_children();
}

int
main(int argc, char **argv)
{
	int n;

	if (argc != 2 || (n = atoi(argv[1])) <= 0) {
		fprintf(stderr, "usage: parksleep CYCLES\n");
		return (2);
	}
	setvbuf(stdout, NULL, _IOLBF, 0);
	res = mmap(NULL, sizeof(*res) * NSLEEPERS, PROT_READ | PROT_WRITE,
	    MAP_SHARED | MAP_ANON, -1, 0);
	if (res == MAP_FAILED)
		fail("mmap: %s", strerror(errno));
	run_sleeps(n);
	run_alarm();
	printf("parksleep: PASS\n");
	return (0);
}
