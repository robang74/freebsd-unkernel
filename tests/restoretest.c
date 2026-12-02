/*-
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 *
 * The guest side of scripts/test-restore.sh (PLAN.md section 3.12,
 * part 4):
 *   restoretest hold MIB	fill MIB MiB with a pattern, print "hold:
 *				ready", and on each SIGUSR1 check the pattern
 *				and print "hold: ok" or "hold: bad at N"
 *   restoretest arc4		print 16 bytes of arc4random(3) in hex
 *   restoretest arandom	print 16 bytes of kern.arandom (the kernel's
 *				arc4random(9)) in hex
 * The holder waits in sigsuspend(), so a park cycle parks it.
 */

#include <sys/types.h>
#include <sys/sysctl.h>

#include <err.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static volatile sig_atomic_t checks;

static void
onusr1(int sig __unused)
{
	checks++;
}

static uint64_t
pattern(size_t i)
{
	return ((i + 1) * 0x9e3779b97f4a7c15ULL ^ 0x5bd1e995a5a5a5a5ULL);
}

static int
hold(size_t mib)
{
	struct sigaction sa;
	sigset_t block, wait;
	uint64_t *p;
	size_t i, n;
	int done;

	n = mib * 1024 * 1024 / sizeof(*p);
	if ((p = malloc(n * sizeof(*p))) == NULL)
		err(1, "malloc");
	for (i = 0; i < n; i++)
		p[i] = pattern(i);
	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = onusr1;
	if (sigaction(SIGUSR1, &sa, NULL) != 0)
		err(1, "sigaction");
	sigemptyset(&block);
	sigaddset(&block, SIGUSR1);
	sigprocmask(SIG_BLOCK, &block, &wait);
	sigdelset(&wait, SIGUSR1);
	printf("hold: ready\n");
	fflush(stdout);
	for (done = 0;;) {
		while (checks == done)
			sigsuspend(&wait);
		done = checks;
		for (i = 0; i < n && p[i] == pattern(i); i++)
			;
		if (i == n)
			printf("hold: ok\n");
		else
			printf("hold: bad at %zu\n", i);
		fflush(stdout);
	}
}

static void
print_hex(const uint8_t *b, size_t n)
{
	size_t i;

	for (i = 0; i < n; i++)
		printf("%02x", b[i]);
	printf("\n");
}

int
main(int argc, char **argv)
{
	uint8_t b[16];
	size_t len;

	if (argc == 3 && strcmp(argv[1], "hold") == 0)
		return (hold(strtoul(argv[2], NULL, 10)));
	if (argc == 2 && strcmp(argv[1], "arc4") == 0) {
		arc4random_buf(b, sizeof(b));
		print_hex(b, sizeof(b));
		return (0);
	}
	if (argc == 2 && strcmp(argv[1], "arandom") == 0) {
		len = sizeof(b);
		if (sysctlbyname("kern.arandom", b, &len, NULL, 0) != 0 ||
		    len != sizeof(b))
			err(1, "kern.arandom");
		print_hex(b, len);
		return (0);
	}
	fprintf(stderr, "usage: restoretest hold MIB | arc4 | arandom\n");
	return (2);
}
