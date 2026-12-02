/*-
 * SPDX-License-Identifier: BSD-2-Clause
 *
 * Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
 */

/*
 * glread: GL through Mesa on surfaceless EGL (PLAN.md section 3.13, part
 * G2; scripts/test-kwgpu-mesa.sh). A GLES2 context with no surface clears
 * a 64 by 64 texture to one colour, draws its left half in another with a
 * shader, reads it back and checks every pixel; it prints the renderer and
 * "glread: PASS" or "glread: FAIL ...".
 *   glread [-e RRGGBB] [-h]
 * -e: the colour the left half must have (default the one drawn, cc2255);
 * another makes the check fail. -h: after the check, keep the context and
 * wait for a signal ("glread: holding").
 * Built dynamically against the image's libEGL and libGLESv2 (libglvnd),
 * not by mktests.sh.
 */

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES2/gl2.h>
#include <err.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define	W	64
#define	H	64
#define	CLEAR	0x336699u	/* the clear colour */
#define	DRAWN	0xcc2255u	/* the left half's colour */

static const char *vsrc =
    "attribute vec2 p;\n"
    "void main() { gl_Position = vec4(p, 0.0, 1.0); }\n";
static const char *fsrc =
    "precision mediump float;\n"
    "uniform vec4 c;\n"
    "void main() { gl_FragColor = c; }\n";

static GLuint
shader(GLenum type, const char *src)
{
	GLuint s;
	GLint ok;
	char log[512];

	s = glCreateShader(type);
	glShaderSource(s, 1, &src, NULL);
	glCompileShader(s);
	glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
	if (!ok) {
		glGetShaderInfoLog(s, sizeof(log), NULL, log);
		printf("glread: FAIL shader: %s\n", log);
		exit(1);
	}
	return (s);
}

/* A channel of RRGGBB as a float the unorm8 conversion maps back exactly. */
static float
chan(unsigned rgb, int shift)
{
	return (((rgb >> shift) & 0xff) / 255.0f);
}

static int
near(const unsigned char *px, unsigned rgb)
{
	for (int i = 0; i < 3; i++)
		if (abs(px[i] - (int)((rgb >> (16 - 8 * i)) & 0xff)) > 1)
			return (0);
	return (px[3] == 0xff);
}

int
main(int argc, char **argv)
{
	static const GLfloat quad[] = { -1, -1, 0, -1, -1, 1, 0, 1 };
	static unsigned char px[W * H * 4];
	PFNEGLGETPLATFORMDISPLAYEXTPROC getdpy;
	EGLDisplay dpy;
	EGLContext ctx;
	EGLint major, minor;
	const EGLint cattr[] = { EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE };
	GLuint tex, fbo, prog;
	GLenum e;
	unsigned expect = DRAWN, want;
	GLint linked;
	int ch, hold = 0, bad = 0, x, y;
	const char *exts;
	char *end;

	while ((ch = getopt(argc, argv, "e:h")) != -1) {
		switch (ch) {
		case 'e':
			expect = strtoul(optarg, &end, 16);
			if (*end != '\0' || strlen(optarg) != 6)
				errx(2, "-e wants RRGGBB");
			break;
		case 'h':
			hold = 1;
			break;
		default:
			fprintf(stderr, "usage: glread [-e RRGGBB] [-h]\n");
			return (2);
		}
	}
	setvbuf(stdout, NULL, _IOLBF, 0);

	getdpy = (PFNEGLGETPLATFORMDISPLAYEXTPROC)
	    eglGetProcAddress("eglGetPlatformDisplayEXT");
	if (getdpy == NULL) {
		printf("glread: FAIL no eglGetPlatformDisplayEXT\n");
		return (1);
	}
	dpy = getdpy(EGL_PLATFORM_SURFACELESS_MESA, EGL_DEFAULT_DISPLAY, NULL);
	if (dpy == EGL_NO_DISPLAY || !eglInitialize(dpy, &major, &minor)) {
		printf("glread: FAIL eglInitialize: 0x%x\n", eglGetError());
		return (1);
	}
	exts = eglQueryString(dpy, EGL_EXTENSIONS);
	if (exts == NULL || strstr(exts, "EGL_KHR_surfaceless_context") == NULL ||
	    strstr(exts, "EGL_KHR_no_config_context") == NULL) {
		printf("glread: FAIL no surfaceless or no-config contexts\n");
		return (1);
	}
	eglBindAPI(EGL_OPENGL_ES_API);
	ctx = eglCreateContext(dpy, EGL_NO_CONFIG_KHR, EGL_NO_CONTEXT, cattr);
	if (ctx == EGL_NO_CONTEXT ||
	    !eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, ctx)) {
		printf("glread: FAIL context: 0x%x\n", eglGetError());
		return (1);
	}
	printf("glread: EGL %d.%d, renderer %s\n", major, minor,
	    (const char *)glGetString(GL_RENDERER));

	glGenTextures(1, &tex);
	glBindTexture(GL_TEXTURE_2D, tex);
	glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, W, H, 0, GL_RGBA,
	    GL_UNSIGNED_BYTE, NULL);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
	glGenFramebuffers(1, &fbo);
	glBindFramebuffer(GL_FRAMEBUFFER, fbo);
	glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
	    GL_TEXTURE_2D, tex, 0);
	if ((e = glCheckFramebufferStatus(GL_FRAMEBUFFER)) !=
	    GL_FRAMEBUFFER_COMPLETE) {
		printf("glread: FAIL framebuffer status 0x%x\n", e);
		return (1);
	}

	prog = glCreateProgram();
	glAttachShader(prog, shader(GL_VERTEX_SHADER, vsrc));
	glAttachShader(prog, shader(GL_FRAGMENT_SHADER, fsrc));
	glBindAttribLocation(prog, 0, "p");
	glLinkProgram(prog);
	glGetProgramiv(prog, GL_LINK_STATUS, &linked);
	if (!linked) {
		printf("glread: FAIL program link\n");
		return (1);
	}
	glUseProgram(prog);

	glViewport(0, 0, W, H);
	glClearColor(chan(CLEAR, 16), chan(CLEAR, 8), chan(CLEAR, 0), 1);
	glClear(GL_COLOR_BUFFER_BIT);
	glUniform4f(glGetUniformLocation(prog, "c"), chan(DRAWN, 16),
	    chan(DRAWN, 8), chan(DRAWN, 0), 1);
	glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 0, quad);
	glEnableVertexAttribArray(0);
	glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
	glReadPixels(0, 0, W, H, GL_RGBA, GL_UNSIGNED_BYTE, px);
	if ((e = glGetError()) != GL_NO_ERROR) {
		printf("glread: FAIL GL error 0x%x\n", e);
		return (1);
	}

	for (y = 0; y < H; y++) {
		for (x = 0; x < W; x++) {
			want = x < W / 2 ? expect : CLEAR;
			if (near(&px[(y * W + x) * 4], want))
				continue;
			if (bad++ == 0) {
				const unsigned char *p = &px[(y * W + x) * 4];

				printf("glread: (%d,%d) is %02x%02x%02x%02x, "
				    "not %06xff\n", x, y, p[0], p[1], p[2], p[3],
				    want);
			}
		}
	}
	if (bad != 0) {
		printf("glread: FAIL %d of %d pixels\n", bad, W * H);
		return (1);
	}
	printf("glread: PASS\n");
	if (hold) {
		printf("glread: holding\n");
		pause();
	}
	eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
	eglDestroyContext(dpy, ctx);
	eglTerminate(dpy);
	return (0);
}
