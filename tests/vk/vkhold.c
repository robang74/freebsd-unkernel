/*-
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 */

/*
 * A Vulkan program that keeps its device busy until the device fails:
 * every 200 ms it fills a mapped buffer with the round's number on the
 * GPU and checks it (odd rounds fill to VK_WHOLE_SIZE, even ones name
 * the size). It prints "vkhold: ready" once the device works and
 * exits non-zero at the first Vulkan error (CHECK in unkernel's
 * vk-common.h) or wrong value. scripts/test-kwvk.sh pauses the page while
 * it runs: after the resume its link to the host is gone and it must end.
 */
#include <unistd.h>

#include "vk-common.h"

int
main(void)
{
	struct ctx c;
	VkBuffer buf;
	VkDeviceMemory mem;
	VkCommandPool pool;
	VkCommandBuffer cb;
	uint32_t *p, i;

	ctx_init(&c, "vkhold");
	host_buffer(&c, 4096, VK_BUFFER_USAGE_TRANSFER_DST_BIT, &buf, &mem);
	CHECK(vkMapMemory(c.dev, mem, 0, VK_WHOLE_SIZE, 0, (void **)&p));
	for (i = 1;; i++) {
		cb = begin_cmds(&c, &pool);
		vkCmdFillBuffer(cb, buf, 0, i % 2 ? VK_WHOLE_SIZE : 4096, i);
		submit_wait(&c, cb);
		vkDestroyCommandPool(c.dev, pool, NULL);
		if (p[0] != i || p[1023] != i) {
			printf("vkhold: round %u read %u %u\n", i, p[0], p[1023]);
			return (1);
		}
		if (i == 1) {
			printf("vkhold: ready\n");
			fflush(stdout);
		}
		usleep(200000);
	}
}
