/*-
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 *
 * Park-and-resume cycles of user threads (sysctl machdep.park, PLAN.md
 * section 3.12), for scripts/test-park.sh:
 *   parktest CYCLES
 * runs CYCLES cycles while sleepers (three processes, one of them with
 * three threads), a spinner, a pipe reader and a vfork loop run. Every
 * cycle must park all user threads, at least the nine of this test; at
 * the end the kernel's count of resumed threads must equal its count of
 * parked ones, and every worker must have made progress. Then a stopped
 * process must fail a cycle, named, and a cycle after it is killed must
 * pass. Sleeps cut by a cycle end in EINTR (nanosleep) or restart.
 * Prints "parktest: <result>" lines, ending with PASS or FAIL.
 */

#include <sys/types.h>
#include <sys/mman.h>
#include <sys/sysctl.h>
#include <sys/wait.h>

#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

/* The threads of this test, all user threads that every cycle parks. */
#define	OUR_THREADS	9

struct counters {
	volatile uint64_t sleeps;
	volatile uint64_t long_sleeps;
	volatile uint64_t thread_sleeps;
	volatile uint64_t spins;
	volatile uint64_t reads;
	volatile uint64_t vforks;
	volatile uint64_t vfork_errors;
};

static struct counters *cnt;
static pid_t workers[8];
static int nworkers;

static void
stop_workers(void)
{
	int i;

	for (i = 0; i < nworkers; i++)
		(void)kill(workers[i], SIGKILL);
	for (i = 0; i < nworkers; i++)
		(void)waitpid(workers[i], NULL, 0);
	nworkers = 0;
}

static void __dead2 __printflike(1, 2)
fail(const char *fmt, ...)
{
	va_list ap;

	printf("parktest: FAIL: ");
	va_start(ap, fmt);
	vprintf(fmt, ap);
	va_end(ap);
	printf("\n");
	fflush(stdout);
	stop_workers();
	exit(1);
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

static void
msleep_ms(long ms)
{
	struct timespec ts;

	ts.tv_sec = ms / 1000;
	ts.tv_nsec = (ms % 1000) * 1000000;
	/* A cycle cuts the sleep with EINTR; the caller loops anyway. */
	(void)nanosleep(&ts, NULL);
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
	double end;

	end = now() + ms / 1e3;
	while (now() < end)
		msleep_ms(ms);
}

/*
 * Run one cycle and wait for its end, at most timeout seconds. Returns the
 * cycle's result (0 or an errno); blocker gets what blocked a failed one.
 */
static int
cycle(char *blocker, size_t blen, double timeout)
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
	deadline = now() + timeout;
	while (get_uint("machdep.park.done") == done) {
		if (now() > deadline)
			fail("no cycle ended in %.0f s", timeout);
		msleep_ms(1);
	}
	len = sizeof(result);
	if (sysctlbyname("machdep.park.result", &result, &len, NULL, 0) != 0)
		fail("sysctl machdep.park.result: %s", strerror(errno));
	len = blen;
	if (sysctlbyname("machdep.park.blocker", blocker, &len, NULL, 0) != 0)
		fail("sysctl machdep.park.blocker: %s", strerror(errno));
	return (result);
}

static pid_t
start(void (*fn)(void *), void *arg)
{
	pid_t pid;

	pid = fork();
	if (pid == -1)
		fail("fork: %s", strerror(errno));
	if (pid == 0) {
		fn(arg);
		_exit(0);
	}
	workers[nworkers++] = pid;
	return (pid);
}

static void
sleeper(void *arg)
{
	long ms = (long)arg;

	for (;;) {
		msleep_ms(ms);
		if (ms > 100)
			cnt->long_sleeps++;
		else
			cnt->sleeps++;
	}
}

static void *
sleeper_thread(void *arg)
{
	long ms = (long)arg;

	for (;;) {
		msleep_ms(ms);
		cnt->thread_sleeps++;
	}
	return (NULL);
}

static void
threaded_sleeper(void *arg __unused)
{
	pthread_t t;

	if (pthread_create(&t, NULL, sleeper_thread, (void *)3L) != 0 ||
	    pthread_create(&t, NULL, sleeper_thread, (void *)40L) != 0) {
		printf("parktest: FAIL: pthread_create\n");
		_exit(1);
	}
	sleeper_thread((void *)7L);
}

static void
spinner(void *arg __unused)
{
	for (;;)
		cnt->spins++;
}

static void
reader(void *arg)
{
	int fd = (int)(intptr_t)arg;
	char c;

	for (;;) {
		if (read(fd, &c, 1) == 1)
			cnt->reads++;
		else if (errno != EINTR)
			_exit(1);
	}
}

static void
vforker(void *arg __unused)
{
	char *const argv[] = { "true", NULL };
	char *const envp[] = { NULL };
	pid_t pid;
	int status;

	for (;;) {
		pid = vfork();
		if (pid == 0) {
			execve("/usr/bin/true", argv, envp);
			_exit(127);
		}
		if (pid == -1 || waitpid(pid, &status, 0) != pid ||
		    !WIFEXITED(status) || WEXITSTATUS(status) != 0)
			cnt->vfork_errors++;
		else
			cnt->vforks++;
	}
}

static void
run_cycles(int n)
{
	char blocker[128];
	struct counters before;
	u_int parked0, resumed0, parked, resumed, users, sum, usecs;
	uint64_t spins;
	double t0, t1, deadline;
	int fds[2], i, r;

	if (pipe(fds) != 0)
		fail("pipe: %s", strerror(errno));
	start(sleeper, (void *)1L);
	start(sleeper, (void *)2000L);
	start(threaded_sleeper, NULL);
	start(spinner, NULL);
	start(reader, (void *)(intptr_t)fds[0]);
	start(vforker, NULL);
	close(fds[0]);
	pause_ms(500);

	before = *cnt;
	parked0 = get_uint("machdep.park.parked");
	resumed0 = get_uint("machdep.park.resumed");
	usecs = sum = 0;
	t0 = now();
	for (i = 1; i <= n; i++) {
		if (i % 10 == 0 && write(fds[1], "x", 1) != 1)
			fail("pipe write: %s", strerror(errno));
		r = cycle(blocker, sizeof(blocker), 10);
		if (r != 0)
			fail("cycle %d: %s, blocked by %s", i, strerror(r),
			    blocker);
		users = get_uint("machdep.park.users");
		if (users < OUR_THREADS)
			fail("cycle %d parked %u user threads, fewer than %d",
			    i, users, OUR_THREADS);
		sum += users;
		usecs += get_uint("machdep.park.usecs");
		/*
		 * The spinner runs again once cycles pause. (While they come
		 * one after another it may get no time: a thread unparked by
		 * one cycle parks in the next as soon as it runs.)
		 */
		if (i % 100 == 0) {
			spins = cnt->spins;
			pause_ms(300);
			if (cnt->spins == spins)
				fail("the spinner did not run after cycle %d", i);
		}
	}
	t1 = now();

	/* Every thread parked has resumed once the last one has run. */
	deadline = now() + 10;
	for (;;) {
		parked = get_uint("machdep.park.parked") - parked0;
		resumed = get_uint("machdep.park.resumed") - resumed0;
		if (parked == resumed || now() > deadline)
			break;
		msleep_ms(10);
	}
	if (parked != resumed)
		fail("%u threads parked, %u resumed", parked, resumed);
	/* What the cycles unparked is what parked itself. */
	if (parked != sum)
		fail("%u threads parked, %u unparked", parked, sum);
	if (parked < (u_int)n * OUR_THREADS)
		fail("%u threads parked in %d cycles", parked, n);

	pause_ms(2500);
	if (cnt->sleeps == before.sleeps ||
	    cnt->long_sleeps == before.long_sleeps ||
	    cnt->thread_sleeps == before.thread_sleeps ||
	    cnt->spins == before.spins || cnt->reads == before.reads ||
	    cnt->vforks == before.vforks)
		fail("a worker made no progress: sleeps %ju long %ju "
		    "threads %ju spins %ju reads %ju vforks %ju",
		    (uintmax_t)(cnt->sleeps - before.sleeps),
		    (uintmax_t)(cnt->long_sleeps - before.long_sleeps),
		    (uintmax_t)(cnt->thread_sleeps - before.thread_sleeps),
		    (uintmax_t)(cnt->spins - before.spins),
		    (uintmax_t)(cnt->reads - before.reads),
		    (uintmax_t)(cnt->vforks - before.vforks));
	if (cnt->vfork_errors != 0)
		fail("%ju vfork children failed", (uintmax_t)cnt->vfork_errors);
	if (cnt->reads != (uint64_t)n / 10)
		fail("the reader got %ju of %d bytes", (uintmax_t)cnt->reads,
		    n / 10);
	printf("parktest: %d cycles ok: %u threads parked and resumed, "
	    "%.0f us a cycle in the kernel, %.1f ms a cycle in all; "
	    "vforks %ju, sleeps %ju, threaded sleeps %ju\n", n, parked,
	    (double)usecs / n, (t1 - t0) * 1000 / n,
	    (uintmax_t)(cnt->vforks - before.vforks),
	    (uintmax_t)(cnt->sleeps - before.sleeps),
	    (uintmax_t)(cnt->thread_sleeps - before.thread_sleeps));
	stop_workers();
	close(fds[1]);
}

/* A stopped process fails a cycle and is named; once it is gone, none. */
static void
run_stopped(void)
{
	char blocker[128], want[64];
	pid_t pid;
	int r, status;

	pid = start(sleeper, (void *)5L);
	if (kill(pid, SIGSTOP) != 0)
		fail("SIGSTOP: %s", strerror(errno));
	if (waitpid(pid, &status, WUNTRACED) != pid || !WIFSTOPPED(status))
		fail("the child did not stop");
	r = cycle(blocker, sizeof(blocker), 20);
	snprintf(want, sizeof(want), "parktest[%d]:", pid);
	if (r != EBUSY)
		fail("a cycle with a stopped process: %s, not EBUSY",
		    r == 0 ? "passed" : strerror(r));
	if (strncmp(blocker, want, strlen(want)) != 0)
		fail("a stopped process blocked as \"%s\", not %s...",
		    blocker, want);
	printf("parktest: a stopped process fails the cycle ok (%s)\n",
	    blocker);
	stop_workers();
	r = cycle(blocker, sizeof(blocker), 10);
	if (r != 0)
		fail("a cycle after the stopped process: %s, blocked by %s",
		    strerror(r), blocker);
	printf("parktest: a cycle after it passes ok\n");
}

int
main(int argc, char **argv)
{
	int n;

	if (argc != 2 || (n = atoi(argv[1])) <= 0) {
		fprintf(stderr, "usage: parktest CYCLES\n");
		return (2);
	}
	setvbuf(stdout, NULL, _IOLBF, 0);
	cnt = mmap(NULL, sizeof(*cnt), PROT_READ | PROT_WRITE,
	    MAP_SHARED | MAP_ANON, -1, 0);
	if (cnt == MAP_FAILED)
		fail("mmap: %s", strerror(errno));
	run_cycles(n);
	run_stopped();
	printf("parktest: PASS\n");
	return (0);
}
