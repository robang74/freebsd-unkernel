# FreeBSD unkernel

The FreeBSD kernel ported to WebAssembly, the way
[unkernel](https://github.com/pithings/unkernel) ported Linux: the kernel
is a wasm64 module, and FreeBSD/arm64 user space runs on kwemu, unkernel's
AArch64 user-mode emulator. It boots in Node and in the browser on
unkernel's host.

**Try it:** https://stass.github.io/freebsd-unkernel/ (a browser with JSPI: recent Chrome, Edge or Safari)

The kernel source is the `wasm` branch of
[stass/freebsd-src-wasm](https://github.com/stass/freebsd-src-wasm)
(`sys/wasm` and a few machine-independent changes). This repository holds
the plan, the build and test scripts and the boot page:

- [PLAN.md](PLAN.md): the design, the phases and the decisions.
- [docs/build.md](docs/build.md): building the kernel and kwemu, booting.
- [docs/design-kva.md](docs/design-kva.md): kernel memory without an MMU.
- [TODO.md](TODO.md): open work.
- `scripts/`: `kbuild.sh` (build), `kboot.sh` (boot under Node),
  `mkworld.sh` (the arm64 world, its packages and kwbox), `mkroot.sh`
  (the kwbox initrd), `mkdistro.sh` (the minimal image), `test-shell.sh`,
  `test-kwblk.sh`, `test-distro.sh` and `test-pkg.sh` (the tests), `web.sh` and
  `deploy-pages.sh` (the page), `bench-*.sh` (a benchmark against the
  same FreeBSD on qemu; [docs/build.md](docs/build.md#benchmark-against-qemu)).
- `web/`: the boot page.

Status: user space is a 16-CURRENT FreeBSD/arm64 world built from the
same tree. The kernel boots single-user on kwbox (a busybox-like crunched
binary) from a tarfs initrd, where `tests/fbtest.c` (fork, exec, signals
and the signal frame, mmap, COW, libthr threads) passes
(`scripts/test-shell.sh`), and multi-user through rc to a root login on
the minimal pkgbase image (UFS in geom_uzip on a host disk;
`scripts/test-distro.sh`). With the host's network (kwnet) and a data
disk for the writable layer, `pkg install python3` works and persists
across reboots (`scripts/test-pkg.sh`, the Phase 3 exit test). The page
keeps its data disk in the browser (OPFS), and its network goes through
the project's Wisp relay (`deploy/wisp`: TCP to ports 80, 443, 22 and
9418, rate and bandwidth limited).

## License

New code is BSD-2-Clause. Code derived from unkernel keeps its GPL-2.0
notice, and the kernel links kwemu (GPL-2.0-or-later), so a built kernel
is distributed under the GPL; the page links the exact sources of the
kernel it runs.
