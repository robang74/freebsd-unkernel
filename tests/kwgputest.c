/*-
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 *
 * kwgpu's render node, /dev/dri/renderD128 (a link to /dev/drm/128;
 * PLAN.md section 3.13, part
 * G2), driven without Mesa; scripts/test-kwgpu.sh runs it under
 * tests/kwgpu-host.ts, whose renderer keeps each resource's texels so a
 * transfer to the host and back returns what was written.
 *   kwgputest all     every ioctl, and the stated errno of each refusal;
 *                     dmabufs (PRIME) between two files and over a socket
 *   kwgputest nobody  as uid/gid 65534 the node does not open (EACCES)
 *   kwgputest hold    hold a context and a resource until /tmp/hold.go
 *                     exists
 *   kwgputest idle    hold an open file, no context, until /tmp/idle.go
 *                     exists; then
 *                     the device is expected gone: commands and a new
 *                     open fail with ENXIO
 * Lines are "kwgputest: ok ..." or "kwgputest: FAIL ...", ending with
 * "kwgputest: PASS" or "kwgputest: FAIL".
 */

#include <sys/types.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "../freebsd-src/sys/wasm/dev/kwgpu/virtgpu_drm.h"

/* The numbers FreeBSD's libdrm 2.4 headers give (checked on the build host). */
_Static_assert(DRM_IOCTL_VERSION == 0xc0406400, "VERSION");
_Static_assert(DRM_IOCTL_GEM_CLOSE == 0x80086409, "GEM_CLOSE");
_Static_assert(DRM_IOCTL_GET_CAP == 0xc010640c, "GET_CAP");
_Static_assert(DRM_IOCTL_SET_CLIENT_CAP == 0x8010640d, "SET_CLIENT_CAP");
_Static_assert(DRM_IOCTL_PRIME_HANDLE_TO_FD == 0xc00c642d, "HANDLE_TO_FD");
_Static_assert(DRM_IOCTL_PRIME_FD_TO_HANDLE == 0xc00c642e, "FD_TO_HANDLE");
_Static_assert(DRM_IOCTL_VIRTGPU_MAP == 0xc0106441, "MAP");
_Static_assert(DRM_IOCTL_VIRTGPU_EXECBUFFER == 0xc0406442, "EXECBUFFER");
_Static_assert(DRM_IOCTL_VIRTGPU_GETPARAM == 0xc0106443, "GETPARAM");
_Static_assert(DRM_IOCTL_VIRTGPU_RESOURCE_CREATE == 0xc0386444, "CREATE");
_Static_assert(DRM_IOCTL_VIRTGPU_RESOURCE_INFO == 0xc0106445, "INFO");
_Static_assert(DRM_IOCTL_VIRTGPU_TRANSFER_FROM_HOST == 0xc02c6446, "FROM");
_Static_assert(DRM_IOCTL_VIRTGPU_TRANSFER_TO_HOST == 0xc02c6447, "TO");
_Static_assert(DRM_IOCTL_VIRTGPU_WAIT == 0xc0086448, "WAIT");
_Static_assert(DRM_IOCTL_VIRTGPU_GET_CAPS == 0xc0186449, "GET_CAPS");

#define	NODE		"/dev/dri/renderD128"
#define	PIPE_BUFFER	0
#define	PIPE_TEXTURE_2D	2
#define	B8G8R8A8	1
#define	BIND_RENDER	2
#define	W		64
#define	H		64

static int failed;

static void
ok(int cond, const char *what, int err)
{
	if (cond)
		printf("kwgputest: ok %s\n", what);
	else {
		printf("kwgputest: FAIL %s (errno %d: %s)\n", what, err,
		    strerror(err));
		failed = 1;
	}
}

/* ioctl(2) is expected to fail with want. */
static void
refused(int fd, unsigned long cmd, void *arg, int want, const char *what)
{
	char buf[160];
	int r;

	r = ioctl(fd, cmd, arg);
	snprintf(buf, sizeof(buf), "%s: %s", what, strerror(want));
	ok(r == -1 && errno == want, buf, r == 0 ? 0 : errno);
}

static uint64_t
wired(void)
{
	uint64_t v;
	size_t len;

	len = sizeof(v);
	if (sysctlbyname("dev.kwgpu.0.wired", &v, &len, NULL, 0) != 0)
		return (UINT64_MAX);
	return (v);
}

static int
getparam(int fd, uint64_t param, int *value)
{
	struct drm_virtgpu_getparam gp = { .param = param,
	    .value = (uintptr_t)value };

	*value = -1;
	return (ioctl(fd, DRM_IOCTL_VIRTGPU_GETPARAM, &gp));
}

static int
create(int fd, uint32_t target, uint32_t w, uint32_t h, uint32_t size,
    struct drm_virtgpu_resource_create *rc)
{
	memset(rc, 0, sizeof(*rc));
	rc->target = target;
	rc->format = B8G8R8A8;
	rc->bind = BIND_RENDER;
	rc->width = w;
	rc->height = h;
	rc->depth = 1;
	rc->array_size = 1;
	rc->size = size;
	return (ioctl(fd, DRM_IOCTL_VIRTGPU_RESOURCE_CREATE, rc));
}

static int
xfer(int fd, unsigned long cmd, uint32_t handle, uint32_t x, uint32_t w,
    uint32_t level, uint32_t offset)
{
	struct drm_virtgpu_3d_transfer_to_host t;

	memset(&t, 0, sizeof(t));
	t.bo_handle = handle;
	t.box.x = x;
	t.box.w = w;
	t.box.h = H;
	t.box.d = 1;
	t.level = level;
	t.offset = offset;
	return (ioctl(fd, cmd, &t));
}

static int
waitbo(int fd, uint32_t handle, uint32_t flags)
{
	struct drm_virtgpu_3d_wait wt = { .handle = handle, .flags = flags };

	return (ioctl(fd, DRM_IOCTL_VIRTGPU_WAIT, &wt));
}

static int
gemclose(int fd, uint32_t handle)
{
	struct drm_gem_close gc = { .handle = handle };

	return (ioctl(fd, DRM_IOCTL_GEM_CLOSE, &gc));
}

static int
export(int fd, uint32_t handle, uint32_t flags)
{
	struct drm_prime_handle ph = { .handle = handle, .flags = flags,
	    .fd = -1 };

	if (ioctl(fd, DRM_IOCTL_PRIME_HANDLE_TO_FD, &ph) == -1)
		return (-1);
	return (ph.fd);
}

/* The handle dmabuf has in fd, or 0 with errno set. */
static uint32_t
import(int fd, int dmabuf)
{
	struct drm_prime_handle ph = { .fd = dmabuf };

	if (ioctl(fd, DRM_IOCTL_PRIME_FD_TO_HANDLE, &ph) == -1)
		return (0);
	return (ph.handle);
}

static uint32_t
resource(int fd, uint32_t handle)
{
	struct drm_virtgpu_resource_info ri = { .bo_handle = handle };

	if (ioctl(fd, DRM_IOCTL_VIRTGPU_RESOURCE_INFO, &ri) == -1)
		return (0);
	return (ri.res_handle);
}

/* Send fd over a unix socket pair and return the received descriptor. */
static int
passfd(int fd)
{
	char cbuf[CMSG_SPACE(sizeof(int))], c;
	struct cmsghdr *cm;
	struct msghdr mh;
	struct iovec iov;
	int sv[2], got;

	if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == -1)
		return (-1);
	got = -1;
	c = 'x';
	iov.iov_base = &c;
	iov.iov_len = 1;
	memset(&mh, 0, sizeof(mh));
	mh.msg_iov = &iov;
	mh.msg_iovlen = 1;
	mh.msg_control = cbuf;
	mh.msg_controllen = sizeof(cbuf);
	cm = CMSG_FIRSTHDR(&mh);
	cm->cmsg_level = SOL_SOCKET;
	cm->cmsg_type = SCM_RIGHTS;
	cm->cmsg_len = CMSG_LEN(sizeof(int));
	memcpy(CMSG_DATA(cm), &fd, sizeof(int));
	if (sendmsg(sv[0], &mh, 0) == 1) {
		mh.msg_controllen = sizeof(cbuf);
		if (recvmsg(sv[1], &mh, 0) == 1 &&
		    (cm = CMSG_FIRSTHDR(&mh)) != NULL &&
		    cm->cmsg_type == SCM_RIGHTS)
			memcpy(&got, CMSG_DATA(cm), sizeof(int));
	}
	close(sv[0]);
	close(sv[1]);
	return (got);
}

static void
t_generic(int fd)
{
	struct drm_version v;
	struct drm_get_cap gc;
	struct drm_set_client_cap sc;
	struct drm_virtgpu_get_caps caps;
	struct stat st;
	static uint8_t capbuf[4096];
	char name[32], date[32], desc[64];
	int val;

	ok(fstat(fd, &st) == 0 && (st.st_mode & 0777) == 0660 &&
	    st.st_uid == 0 && st.st_gid == 44, "node is root:video 0660", errno);

	memset(&v, 0, sizeof(v));
	memset(name, 0, sizeof(name));
	v.name = name;
	v.name_len = sizeof(name) - 1;
	v.date = date;
	v.date_len = sizeof(date);
	v.desc = desc;
	v.desc_len = sizeof(desc);
	ok(ioctl(fd, DRM_IOCTL_VERSION, &v) == 0 &&
	    strcmp(name, "virtio_gpu") == 0 && v.name_len == 10 &&
	    v.version_major == 0 && v.version_minor == 0,
	    "VERSION is virtio_gpu 0.0", errno);
	memset(&v, 0, sizeof(v));
	ok(ioctl(fd, DRM_IOCTL_VERSION, &v) == 0 && v.name_len == 10,
	    "VERSION with no buffers gives the lengths", errno);
	v.name = (char *)8;
	v.name_len = 10;
	refused(fd, DRM_IOCTL_VERSION, &v, EFAULT, "VERSION to a bad address");

	ok(getparam(fd, VIRTGPU_PARAM_3D_FEATURES, &val) == 0 && val == 1,
	    "GETPARAM 3D_FEATURES 1", errno);
	ok(getparam(fd, VIRTGPU_PARAM_CAPSET_QUERY_FIX, &val) == 0 &&
	    val == 1, "GETPARAM CAPSET_QUERY_FIX 1", errno);
	ok(getparam(fd, VIRTGPU_PARAM_RESOURCE_BLOB, &val) == 0 && val == 0,
	    "GETPARAM RESOURCE_BLOB 0", errno);
	ok(getparam(fd, VIRTGPU_PARAM_HOST_VISIBLE, &val) == 0 && val == 0,
	    "GETPARAM HOST_VISIBLE 0", errno);
	ok(getparam(fd, VIRTGPU_PARAM_CROSS_DEVICE, &val) == 0 && val == 0,
	    "GETPARAM CROSS_DEVICE 0", errno);
	ok(getparam(fd, VIRTGPU_PARAM_CONTEXT_INIT, &val) == 0 && val == 0,
	    "GETPARAM CONTEXT_INIT 0", errno);
	ok(getparam(fd, VIRTGPU_PARAM_SUPPORTED_CAPSET_IDs, &val) == 0 &&
	    val == 6, "GETPARAM SUPPORTED_CAPSET_IDs 1 and 2", errno);
	ok(getparam(fd, 99, &val) == -1 && errno == EINVAL,
	    "GETPARAM 99: EINVAL", errno);
	{
		struct drm_virtgpu_getparam gp = { .param = 1, .value = 8 };
		refused(fd, DRM_IOCTL_VIRTGPU_GETPARAM, &gp, EFAULT,
		    "GETPARAM to a bad address");
	}

	gc.capability = DRM_CAP_PRIME;
	ok(ioctl(fd, DRM_IOCTL_GET_CAP, &gc) == 0 && gc.value ==
	    (DRM_PRIME_CAP_IMPORT | DRM_PRIME_CAP_EXPORT),
	    "GET_CAP PRIME: import and export", errno);
	gc.capability = DRM_CAP_SYNCOBJ;
	ok(ioctl(fd, DRM_IOCTL_GET_CAP, &gc) == 0 && gc.value == 0,
	    "GET_CAP SYNCOBJ 0", errno);
	gc.capability = 0x9999;
	refused(fd, DRM_IOCTL_GET_CAP, &gc, EINVAL, "GET_CAP 0x9999");
	sc.capability = 1;
	sc.value = 1;
	refused(fd, DRM_IOCTL_SET_CLIENT_CAP, &sc, EINVAL, "SET_CLIENT_CAP");

	memset(&caps, 0, sizeof(caps));
	caps.cap_set_id = 2;
	caps.cap_set_ver = 2;
	caps.addr = (uintptr_t)capbuf;
	caps.size = sizeof(capbuf);
	memset(capbuf, 0xa5, sizeof(capbuf));
	ok(ioctl(fd, DRM_IOCTL_VIRTGPU_GET_CAPS, &caps) == 0 &&
	    capbuf[1407] != 0xa5 && capbuf[1408] == 0xa5,
	    "GET_CAPS 2 version 2: 1408 bytes", errno);
	caps.cap_set_id = 1;
	caps.cap_set_ver = 1;
	caps.size = 16;
	memset(capbuf, 0xa5, sizeof(capbuf));
	ok(ioctl(fd, DRM_IOCTL_VIRTGPU_GET_CAPS, &caps) == 0 &&
	    capbuf[15] != 0xa5 && capbuf[16] == 0xa5,
	    "GET_CAPS 1 version 1: the 16 bytes asked", errno);
	caps.cap_set_id = 3;
	refused(fd, DRM_IOCTL_VIRTGPU_GET_CAPS, &caps, EINVAL,
	    "GET_CAPS of capset 3");
	caps.cap_set_id = 2;
	caps.cap_set_ver = 3;
	refused(fd, DRM_IOCTL_VIRTGPU_GET_CAPS, &caps, EINVAL,
	    "GET_CAPS of capset 2 version 3");
	caps.cap_set_ver = 2;
	caps.addr = 8;
	refused(fd, DRM_IOCTL_VIRTGPU_GET_CAPS, &caps, EFAULT,
	    "GET_CAPS to a bad address");
	refused(fd, _IOWR('d', 0x4a, struct drm_virtgpu_map), &caps, ENOTTY,
	    "an ioctl the node has not");
}

static void
t_buffers(int fd)
{
	struct drm_virtgpu_resource_create rc, rc2;
	struct drm_virtgpu_resource_info ri;
	struct drm_virtgpu_map map;
	struct drm_virtgpu_execbuffer eb;
	uint32_t cmd[8], *p, bos[2];
	uint64_t w0, max, lim;
	size_t len, i;
	int fd2, bad;
	void *m;

	ok(create(fd, PIPE_TEXTURE_2D, W, H, W * H * 4, &rc) == 0 &&
	    rc.bo_handle != 0 && rc.res_handle != 0,
	    "RESOURCE_CREATE a 64x64 texture", errno);
	memset(&ri, 0, sizeof(ri));
	ri.bo_handle = rc.bo_handle;
	ok(ioctl(fd, DRM_IOCTL_VIRTGPU_RESOURCE_INFO, &ri) == 0 &&
	    ri.res_handle == rc.res_handle && ri.size == W * H * 4,
	    "RESOURCE_INFO names it", errno);
	ri.bo_handle = 0x7777;
	refused(fd, DRM_IOCTL_VIRTGPU_RESOURCE_INFO, &ri, ENOENT,
	    "RESOURCE_INFO of a bad handle");

	/* Another file does not see this one's handles. */
	fd2 = open(NODE, O_RDWR);
	ri.bo_handle = rc.bo_handle;
	refused(fd2, DRM_IOCTL_VIRTGPU_RESOURCE_INFO, &ri, ENOENT,
	    "RESOURCE_INFO of another file's handle");
	close(fd2);

	/* Map it, write a pattern, send it to the host, clear, read back. */
	memset(&map, 0, sizeof(map));
	map.handle = rc.bo_handle;
	ok(ioctl(fd, DRM_IOCTL_VIRTGPU_MAP, &map) == 0, "MAP", errno);
	m = mmap(NULL, W * H * 4, PROT_READ | PROT_WRITE, MAP_SHARED, fd,
	    map.offset);
	ok(m != MAP_FAILED, "mmap of the buffer", errno);
	if (m == MAP_FAILED)
		return;
	p = m;
	for (bad = 0, i = 0; i < W * H; i++)
		bad += p[i] != 0;
	ok(bad == 0, "the buffer starts zeroed", 0);
	for (i = 0; i < W * H; i++)
		p[i] = 0x10000000u + (uint32_t)i;
	ok(xfer(fd, DRM_IOCTL_VIRTGPU_TRANSFER_TO_HOST, rc.bo_handle, 0, W,
	    0, 0) == 0, "TRANSFER_TO_HOST", errno);
	ok(waitbo(fd, rc.bo_handle, 0) == 0, "WAIT", errno);
	memset(p, 0, W * H * 4);
	ok(xfer(fd, DRM_IOCTL_VIRTGPU_TRANSFER_FROM_HOST, rc.bo_handle, 0, W,
	    0, 0) == 0, "TRANSFER_FROM_HOST", errno);
	ok(waitbo(fd, rc.bo_handle, 0) == 0, "WAIT for the readback", errno);
	ok(waitbo(fd, rc.bo_handle, VIRTGPU_WAIT_NOWAIT) == 0,
	    "WAIT NOWAIT on an idle buffer", errno);
	for (bad = 0, i = 0; i < W * H; i++)
		if (p[i] != 0x10000000u + (uint32_t)i && bad++ == 0)
			printf("kwgputest: word %zu is %#x\n", i, p[i]);
	ok(bad == 0, "the readback is what was written", 0);

	/* Bad handles, offsets and boxes. */
	map.handle = 0x7777;
	refused(fd, DRM_IOCTL_VIRTGPU_MAP, &map, ENOENT, "MAP of a bad handle");
	map.handle = rc.bo_handle;
	ioctl(fd, DRM_IOCTL_VIRTGPU_MAP, &map);
	ok(mmap(NULL, W * H * 4 + 4096, PROT_READ, MAP_SHARED, fd,
	    map.offset) == MAP_FAILED && errno == EINVAL,
	    "mmap past the buffer's end: EINVAL", errno);
	ok(mmap(NULL, 4096, PROT_READ, MAP_SHARED, fd,
	    map.offset + W * H * 4) == MAP_FAILED && errno == EINVAL,
	    "mmap at the buffer's end: EINVAL", errno);
	ok(mmap(NULL, 4096, PROT_READ, MAP_SHARED, fd,
	    (off_t)0x7777 << 32) == MAP_FAILED && errno == EINVAL,
	    "mmap of a bad handle's offset: EINVAL", errno);
	ok(mmap(NULL, 4096, PROT_READ, MAP_SHARED, fd, 0) == MAP_FAILED &&
	    errno == EINVAL, "mmap at offset 0: EINVAL", errno);
	ok(xfer(fd, DRM_IOCTL_VIRTGPU_TRANSFER_TO_HOST, 0x7777, 0, W, 0,
	    0) == -1 && errno == ENOENT, "TRANSFER_TO_HOST of a bad handle: "
	    "ENOENT", errno);
	ok(xfer(fd, DRM_IOCTL_VIRTGPU_TRANSFER_TO_HOST, rc.bo_handle, 1, W,
	    0, 0) == -1 && errno == EINVAL, "TRANSFER_TO_HOST of a box past "
	    "the width: EINVAL", errno);
	ok(xfer(fd, DRM_IOCTL_VIRTGPU_TRANSFER_FROM_HOST, rc.bo_handle,
	    0xfffffff0u, 0x20, 0, 0) == -1 && errno == EINVAL,
	    "TRANSFER_FROM_HOST of a box that wraps: EINVAL", errno);
	ok(xfer(fd, DRM_IOCTL_VIRTGPU_TRANSFER_TO_HOST, rc.bo_handle, 0, W,
	    1, 0) == -1 && errno == EINVAL, "TRANSFER_TO_HOST of level 1 of "
	    "a texture with one: EINVAL", errno);
	ok(xfer(fd, DRM_IOCTL_VIRTGPU_TRANSFER_TO_HOST, rc.bo_handle, 0, W,
	    0, W * H * 4) == -1 && errno == EINVAL, "TRANSFER_TO_HOST at an "
	    "offset past the end: EINVAL", errno);
	{
		struct drm_virtgpu_3d_transfer_to_host t;

		memset(&t, 0, sizeof(t));
		t.bo_handle = rc.bo_handle;
		t.box.w = W;
		t.box.h = 1;
		t.box.z = 1;
		t.box.d = 1;
		refused(fd, DRM_IOCTL_VIRTGPU_TRANSFER_TO_HOST, &t, EINVAL,
		    "TRANSFER_TO_HOST of layer 1 of one");
	}
	refused(fd, DRM_IOCTL_VIRTGPU_WAIT, &(struct drm_virtgpu_3d_wait){
	    .handle = 0x7777 }, ENOENT, "WAIT of a bad handle");

	/* EXECBUFFER. */
	memset(cmd, 0, sizeof(cmd));
	memset(&eb, 0, sizeof(eb));
	bos[0] = rc.bo_handle;
	eb.command = (uintptr_t)cmd;
	eb.size = sizeof(cmd);
	eb.bo_handles = (uintptr_t)bos;
	eb.num_bo_handles = 1;
	eb.fence_fd = -1;
	ok(ioctl(fd, DRM_IOCTL_VIRTGPU_EXECBUFFER, &eb) == 0, "EXECBUFFER",
	    errno);
	ok(waitbo(fd, rc.bo_handle, 0) == 0, "WAIT after EXECBUFFER", errno);
	eb.flags = VIRTGPU_EXECBUF_FENCE_FD_OUT;
	refused(fd, DRM_IOCTL_VIRTGPU_EXECBUFFER, &eb, EINVAL,
	    "EXECBUFFER asking a fence descriptor");
	eb.flags = 0;
	eb.num_in_syncobjs = 1;
	refused(fd, DRM_IOCTL_VIRTGPU_EXECBUFFER, &eb, EINVAL,
	    "EXECBUFFER with a syncobj");
	eb.num_in_syncobjs = 0;
	eb.size = 1024 * 1024 + 4;
	refused(fd, DRM_IOCTL_VIRTGPU_EXECBUFFER, &eb, ENOMEM,
	    "EXECBUFFER of 1 MiB and 4 bytes");
	eb.size = sizeof(cmd);
	eb.num_bo_handles = 16385;
	refused(fd, DRM_IOCTL_VIRTGPU_EXECBUFFER, &eb, ENOMEM,
	    "EXECBUFFER naming 16385 buffers");
	bos[1] = 0x7777;
	eb.num_bo_handles = 2;
	refused(fd, DRM_IOCTL_VIRTGPU_EXECBUFFER, &eb, ENOENT,
	    "EXECBUFFER naming a bad handle");
	eb.num_bo_handles = 1;
	eb.command = 8;
	refused(fd, DRM_IOCTL_VIRTGPU_EXECBUFFER, &eb, EFAULT,
	    "EXECBUFFER from a bad address");

	/* Sizes and limits. */
	ok(create(fd, PIPE_BUFFER, 16, 1, 0, &rc2) == 0, "RESOURCE_CREATE of "
	    "size 0", errno);
	ri.bo_handle = rc2.bo_handle;
	ok(ioctl(fd, DRM_IOCTL_VIRTGPU_RESOURCE_INFO, &ri) == 0 &&
	    ri.size == 4096, "size 0 is one page", errno);
	ok(gemclose(fd, rc2.bo_handle) == 0, "GEM_CLOSE", errno);
	refused(fd, DRM_IOCTL_GEM_CLOSE, &(struct drm_gem_close){
	    .handle = rc2.bo_handle }, EINVAL, "GEM_CLOSE of a closed handle");
	ok(create(fd, PIPE_BUFFER, 64 << 20, 1, (64 << 20) + 1, &rc2) == -1 &&
	    errno == ENOMEM, "RESOURCE_CREATE past 64 MiB: ENOMEM", errno);
	len = sizeof(max);
	w0 = wired();
	ok(sysctlbyname("hw.kwgpu.wired_max", &max, &len, NULL, 0) == 0 &&
	    w0 != UINT64_MAX, "the wired total and its ceiling", errno);
	lim = w0 + 8192;
	sysctlbyname("hw.kwgpu.wired_max", NULL, NULL, &lim, sizeof(lim));
	ok(create(fd, PIPE_BUFFER, 8192, 1, 8192, &rc2) == 0,
	    "RESOURCE_CREATE up to the ceiling", errno);
	ok(create(fd, PIPE_BUFFER, 16, 1, 16, &rc2) == -1 && errno == ENOMEM,
	    "RESOURCE_CREATE past the ceiling: ENOMEM", errno);
	sysctlbyname("hw.kwgpu.wired_max", NULL, NULL, &max, sizeof(max));
	ok(wired() == w0 + 8192, "the wired total counts it", 0);

	/* The mapping outlives its handle. */
	ok(gemclose(fd, rc.bo_handle) == 0, "GEM_CLOSE of the mapped buffer",
	    errno);
	ok(p[5] == 0x10000005u, "the mapping outlives the handle", 0);
	munmap(m, W * H * 4);
}

/*
 * Dmabufs: a buffer exported from one file is imported into another, also
 * after passing over a socket, with one handle per file and buffer; a
 * dmabuf keeps its buffer after the exporter's handle is gone; nothing but
 * a dmabuf imports.
 */
static void
t_prime(int fd)
{
	struct drm_virtgpu_resource_create rc, rc2;
	struct stat st, st2;
	uint32_t h, h2;
	int d, d2, d3, fd2, mfd;

	ok(create(fd, PIPE_TEXTURE_2D, W, H, W * H * 4, &rc) == 0,
	    "RESOURCE_CREATE a buffer to export", errno);
	ok(create(fd, PIPE_BUFFER, 4096, 1, 4096, &rc2) == 0,
	    "RESOURCE_CREATE another", errno);
	d = export(fd, rc.bo_handle, DRM_CLOEXEC | DRM_RDWR);
	ok(d >= 0 && (fcntl(d, F_GETFD) & FD_CLOEXEC) != 0,
	    "PRIME_HANDLE_TO_FD, close-on-exec", errno);
	d2 = export(fd, rc.bo_handle, 0);
	ok(d2 >= 0 && (fcntl(d2, F_GETFD) & FD_CLOEXEC) == 0,
	    "PRIME_HANDLE_TO_FD again, without DRM_CLOEXEC", errno);
	ok(export(fd, rc.bo_handle, 0x1) == -1 && errno == EINVAL,
	    "PRIME_HANDLE_TO_FD with an unknown flag: EINVAL", errno);
	ok(export(fd, 0x7fff, 0) == -1 && errno == ENOENT,
	    "PRIME_HANDLE_TO_FD of a bad handle: ENOENT", errno);
	d3 = export(fd, rc2.bo_handle, 0);
	ok(fstat(d, &st) == 0 && fstat(d2, &st2) == 0 &&
	    st.st_dev == st2.st_dev && st.st_ino == st2.st_ino &&
	    st.st_size == W * H * 4, "two exports of a buffer: one identity, "
	    "its size", errno);
	ok(fstat(d3, &st2) == 0 && st2.st_ino != st.st_ino,
	    "another buffer: another identity", errno);
	ok(read(d, &h, sizeof(h)) == -1 && lseek(d, 0, SEEK_END) == -1 &&
	    mmap(NULL, 4096, PROT_READ, MAP_SHARED, d, 0) == MAP_FAILED,
	    "a dmabuf is not read, sought or mapped", 0);
	ok(import(fd, d) == rc.bo_handle,
	    "PRIME_FD_TO_HANDLE in the exporting file: its handle", errno);

	fd2 = open(NODE, O_RDWR);
	ok(fd2 >= 0, "open a second file", errno);
	h = import(fd2, d);
	ok(h != 0 && resource(fd2, h) == rc.res_handle,
	    "PRIME_FD_TO_HANDLE in another file names the resource", errno);
	ok(import(fd2, d) == h, "importing one dmabuf twice: one handle",
	    errno);
	ok(import(fd2, d2) == h, "importing another export of it: one handle",
	    errno);
	ok(xfer(fd2, DRM_IOCTL_VIRTGPU_TRANSFER_TO_HOST, h, 0, W, 0, 0) == 0,
	    "TRANSFER_TO_HOST through the imported handle", errno);
	h2 = import(fd2, d3);
	ok(h2 != 0 && h2 != h, "another buffer: another handle", errno);
	mfd = memfd_create("kwgputest", 0);
	ok(mfd >= 0 && import(fd2, mfd) == 0 && errno == EINVAL,
	    "PRIME_FD_TO_HANDLE of a memfd: EINVAL", errno);
	ok(import(fd2, fd) == 0 && errno == EINVAL,
	    "PRIME_FD_TO_HANDLE of the node: EINVAL", errno);
	ok(import(fd2, 1000) == 0 && errno == EBADF,
	    "PRIME_FD_TO_HANDLE of no descriptor: EBADF", errno);
	close(mfd);

	/* The dmabuf, not the exporter's handle, keeps the buffer. */
	ok(gemclose(fd, rc.bo_handle) == 0 && gemclose(fd2, h) == 0,
	    "GEM_CLOSE both handles", errno);
	close(d2);
	d2 = passfd(d);
	close(d);
	ok(d2 >= 0, "the dmabuf passes over a unix socket", errno);
	h = import(fd2, d2);
	ok(h != 0 && resource(fd2, h) == rc.res_handle,
	    "the passed dmabuf imports, its buffer kept", errno);
	ok(import(fd2, d2) == h, "and imports twice to one handle", errno);
	close(d2);
	close(d3);
	ok(gemclose(fd, rc2.bo_handle) == 0, "GEM_CLOSE the other buffer",
	    errno);
	close(fd2);
}

static int
t_all(void)
{
	uint64_t w0;
	int fd;

	w0 = wired();
	fd = open(NODE, O_RDWR);
	ok(fd >= 0, "open " NODE, errno);
	if (fd < 0)
		return (1);
	t_generic(fd);
	t_buffers(fd);
	t_prime(fd);
	close(fd);
	ok(wired() == w0, "the wired total is back at its start", 0);
	return (failed);
}

/* Wait for the host to create file (polled, so a restore cannot lose it). */
static void
waitgo(const char *file)
{
	while (access(file, F_OK) != 0)
		usleep(100000);
}

/* Hold a context that has submitted and a resource. */
static int
t_hold(void)
{
	struct drm_virtgpu_resource_create rc;
	struct drm_virtgpu_execbuffer eb;
	uint32_t cmd[2] = { 0, 0 };
	int fd;

	fd = open(NODE, O_RDWR);
	ok(fd >= 0 && create(fd, PIPE_BUFFER, 4096, 1, 4096, &rc) == 0,
	    "hold: a resource", errno);
	memset(&eb, 0, sizeof(eb));
	eb.command = (uintptr_t)cmd;
	eb.size = sizeof(cmd);
	ok(ioctl(fd, DRM_IOCTL_VIRTGPU_EXECBUFFER, &eb) == 0,
	    "hold: a context that submitted", errno);
	printf("kwgputest: holding\n");
	fflush(stdout);
	waitgo("/tmp/hold.go");
	return (failed);
}

/* An open file across a restore that leaves the device gone. */
static int
t_idle(void)
{
	struct drm_virtgpu_resource_create rc;
	struct drm_virtgpu_get_caps caps;
	uint8_t buf[16];
	int fd, fd2;

	fd = open(NODE, O_RDWR);
	ok(fd >= 0, "idle: open", errno);
	printf("kwgputest: idle\n");
	fflush(stdout);
	waitgo("/tmp/idle.go");
	memset(&caps, 0, sizeof(caps));
	caps.cap_set_id = 2;
	caps.cap_set_ver = 2;
	caps.addr = (uintptr_t)buf;
	caps.size = sizeof(buf);
	refused(fd, DRM_IOCTL_VIRTGPU_GET_CAPS, &caps, ENXIO,
	    "gone: GET_CAPS");
	ok(create(fd, PIPE_BUFFER, 16, 1, 16, &rc) == -1 && errno == ENXIO,
	    "gone: RESOURCE_CREATE: ENXIO", errno);
	fd2 = open(NODE, O_RDWR);
	ok(fd2 == -1 && errno == ENXIO, "gone: open: ENXIO", errno);
	close(fd);
	return (failed);
}

static int
t_nobody(void)
{
	gid_t g;
	int fd;

	g = 65534;
	if (setgroups(1, &g) != 0 || setgid(65534) != 0 ||
	    setuid(65534) != 0) {
		ok(0, "nobody: become uid 65534", errno);
		return (1);
	}
	fd = open(NODE, O_RDWR);
	ok(fd == -1 && errno == EACCES, "nobody cannot open " NODE, errno);
	return (failed);
}

int
main(int argc, char **argv)
{
	int r;

	setvbuf(stdout, NULL, _IOLBF, 0);
	if (argc != 2) {
		fprintf(stderr, "usage: kwgputest all|nobody|hold|idle\n");
		return (2);
	}
	if (strcmp(argv[1], "all") == 0)
		r = t_all();
	else if (strcmp(argv[1], "nobody") == 0)
		r = t_nobody();
	else if (strcmp(argv[1], "hold") == 0)
		r = t_hold();
	else if (strcmp(argv[1], "idle") == 0)
		r = t_idle();
	else
		return (2);
	printf("kwgputest: %s\n", r ? "FAIL" : "PASS");
	return (r);
}
