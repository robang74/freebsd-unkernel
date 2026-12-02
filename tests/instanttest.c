/*-
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 */

/*
 * Guest side of scripts/test-instant.sh: what two restores of one snapshot
 * must not share (PLAN.md section 3.12, part 7).
 *
 *   instanttest isn PORT
 *	Connect 127.0.0.1:PORT+1 to 127.0.0.1:PORT and print the client's
 *	initial send sequence number (TCP_INFO's snd_nxt less the SYN).  The
 *	same 4-tuple in two restores shares the ISN secret unless the kernel
 *	rekeyed it: the numbers then differ only by the ISN clock's offset.
 *	(The kernel draws the secret at its first connection: the test makes
 *	one before the snapshot.)
 *
 *   instanttest rand FILE
 *	Stay running: draw arc4random(3) once (the generator is keyed), then
 *	at each SIGUSR1 write a fresh draw to FILE.  A process that was in
 *	the snapshot keeps libc's generator state unless the kernel bumps the
 *	generation word libc checks before each draw.
 */

#include <sys/types.h>
#include <sys/socket.h>

#include <netinet/in.h>
#include <netinet/tcp.h>

#include <arpa/inet.h>
#include <err.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static volatile sig_atomic_t asked;

static void
onusr1(int sig __unused)
{

	asked = 1;
}

static int
isn(int port)
{
	struct sockaddr_in sin;
	struct tcp_info ti;
	socklen_t len;
	int c, l, on;

	on = 1;
	memset(&sin, 0, sizeof(sin));
	sin.sin_len = sizeof(sin);
	sin.sin_family = AF_INET;
	sin.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	if ((l = socket(AF_INET, SOCK_STREAM, 0)) < 0 ||
	    (c = socket(AF_INET, SOCK_STREAM, 0)) < 0)
		err(1, "socket");
	sin.sin_port = htons(port);
	if (setsockopt(l, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on)) != 0 ||
	    bind(l, (struct sockaddr *)&sin, sizeof(sin)) != 0 ||
	    listen(l, 1) != 0)
		err(1, "listen");
	sin.sin_port = htons(port + 1);
	if (setsockopt(c, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on)) != 0 ||
	    bind(c, (struct sockaddr *)&sin, sizeof(sin)) != 0)
		err(1, "bind");
	sin.sin_port = htons(port);
	if (connect(c, (struct sockaddr *)&sin, sizeof(sin)) != 0)
		err(1, "connect");
	len = sizeof(ti);
	if (getsockopt(c, IPPROTO_TCP, TCP_INFO, &ti, &len) != 0)
		err(1, "TCP_INFO");
	printf("isn %u\n", ti.tcpi_snd_nxt - 1);
	return (0);
}

static int
drawloop(const char *path)
{
	sigset_t set, old;
	FILE *f;

	if (signal(SIGUSR1, onusr1) == SIG_ERR)
		err(1, "signal");
	(void)arc4random();
	sigemptyset(&set);
	sigaddset(&set, SIGUSR1);
	sigprocmask(SIG_BLOCK, &set, &old);
	for (;;) {
		while (!asked)
			sigsuspend(&old);
		asked = 0;
		if ((f = fopen(path, "w")) == NULL)
			err(1, "%s", path);
		fprintf(f, "%08x\n", arc4random());
		fclose(f);
	}
}

int
main(int argc, char **argv)
{

	if (argc == 3 && strcmp(argv[1], "isn") == 0)
		return (isn(atoi(argv[2])));
	if (argc == 3 && strcmp(argv[1], "rand") == 0)
		return (drawloop(argv[2]));
	fprintf(stderr, "usage: instanttest isn PORT | rand FILE\n");
	return (2);
}
