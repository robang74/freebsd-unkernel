# FreeBSD unkernel

The FreeBSD kernel ported to WebAssembly, the way
[unkernel](https://github.com/pithings/unkernel) ported Linux: the kernel
is a wasm64 module, and FreeBSD/arm64 user space runs on kwemu, unkernel's
AArch64 user-mode emulator. It boots in Node and in the browser on
unkernel's host.

**Try it:** https://stass.github.io/freebsd-unkernel/ (Chrome or Edge 137+)

The kernel source is the `wasm` branch of
[stass/freebsd-src-wasm](https://github.com/stass/freebsd-src-wasm)
(`sys/wasm` and a few machine-independent changes). This repository holds
the plan, the build and test scripts and the boot page:

- [PLAN.md](PLAN.md): the design, the phases and the decisions.
- [docs/build.md](docs/build.md): building the kernel and kwemu, booting.
- [docs/design-kva.md](docs/design-kva.md): kernel memory without an MMU.
- [TODO.md](TODO.md): open work.
- `scripts/`: `kbuild.sh` (build), `kboot.sh` (boot under Node),
  `mkroot.sh` (the /rescue root), `test-shell.sh` (the shell test),
  `web.sh` and `deploy-pages.sh` (the page).
- `web/`: the boot page.

Status: the kernel boots to a single-user `/rescue/sh` on a read-only
tarfs root, and `tests/fbtest.c` (fork, exec, signals and the signal
frame, mmap, COW, libthr threads) passes in the guest
(`scripts/test-shell.sh`).

## License

New code is BSD-2-Clause. Code derived from unkernel keeps its GPL-2.0
notice, and the kernel links kwemu (GPL-2.0-or-later), so a built kernel
is distributed under the GPL; the page links the exact sources of the
kernel it runs.
