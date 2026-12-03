# Building

## The FreeBSD wasm kernel

`scripts/kbuild.sh [make args]` builds `freebsd-src` (branch `wasm`) on the
FreeBSD build host (`KB_HOST`, from `scripts/local.env`): it copies `sys/`, `share/mk` and `libkwemu.a`
there, runs `config UNKERNEL` and `make -j64` with LLVM 23, and writes the
log to `/Volumes/Optaine/fbsd-unkernel/logs/kbuild-$KB_NAME.log`. Useful
make arguments: `WASM_LDFLAGS_EXTRA=--error-limit=0` (list every undefined
symbol). `KB_SRC` and `KB_NAME` build another worktree side by side.

## kwemu and unkernel

unkernel's `setup.sh` needs Linux. It runs in the colima container
`unkernel-build` (Ubuntu 24.04, LLVM 22, Zig 0.16, Node 26; unkernel cloned
on the docker volume `unkernel-work` at `/work/unkernel`, this tree mounted
read-only at `/host`):

    docker exec unkernel-build bash -c 'cd /work/unkernel && ./setup.sh'

The UP kwemu library is `/work/unkernel/zig-out/lib/libkwemu.a`; copy it out
for kbuild.sh:

    docker cp unkernel-build:/work/unkernel/zig-out/lib/libkwemu.a \
        /Volumes/Optaine/fbsd-unkernel/kwemu/libkwemu.a

## The boot page

`scripts/web.sh` serves `web/`, a page that boots the kernel in the
browser on unkernel's SDK (imported from `unkernel/js` as source) with an
xterm.js console, and more terminals as tabs (shells over kwtty). It
serves the kernel `kboot.sh` last fetched
(`/Volumes/Optaine/fbsd-unkernel/kernel-main.wasm`) and the minimal
image from `mkdistro.sh` as a read-only disk, read lazily with HTTP range
requests, and boots multi-user to a root shell. Pause saves the running
machine in the browser's IndexedDB and holds it; Continue goes on in
place, and after the tab is closed the next load resumes it instead of
booting (`web/src/session.ts`, `autosuspend.ts`; `scripts/test-session.sh` drives
the page in headless Chromium with playwright-core). `npx vite build` in
`web/` makes a static site in `web/dist/` with both images copied in (the
kernel stripped of DWARF, about 4 MB). The site is relative, so it works
under any path, and needs no special headers: any static host serving
`.wasm` as `application/wasm` and answering range requests (GitHub Pages
does).

`scripts/deploy-pages.sh` publishes the page on GitHub Pages (it refuses a
kernel or unkernel commit that is not public; `DEPLOY_DRY_RUN=1` skips
those checks and the push, and leaves the site in `web/dist/`). After the
page's build it runs `scripts/mkinstant.ts`, which boots the page's
default machine under Node and saves the instant-boot artifact: the
snapshot and the data disk template (about 9.4 MiB gzip), refusing a
machine that holds ssh host keys or entropy files. The kernel, the root
image and the artifact are shipped under content-hashed names, which
`build.json` lists with their SHA-256; a first visit with the default
settings starts from the artifact in about 2.5 s instead of booting
(`scripts/test-instant.sh`; PLAN.md section 3.12). With
`FBSD_INSTANT=DIR` (mkinstant's output), `scripts/web.sh` serves the
artifact too.

## The 32-bit kernel

`kboot.sh` lowers the wasm64 kernel it fetches to 32-bit memory with
Binaryen (`wasm-opt --memory64-lowering --table64-lowering -O2`, Homebrew's
`binaryen`), as unkernel ships Linux, so browsers without memory64 (Safari)
run it. The lowered kernel (`kernel-main.wasm`) is what the tests boot and
the page serves; `KB_WASM64=1` boots the wasm64 original
(`kernel-main.wasm64`).

## User space

`scripts/mkworld.sh` builds, on the build host, a FreeBSD/arm64 world from
the same tree (16-CURRENT; production malloc, no compiler or debug files),
its pkgbase packages as a local repository, and kwbox
(`rescue/kwbox`), which it copies back as
`/Volumes/Optaine/fbsd-unkernel/kwbox.tar`. `MKW_STEPS=kwbox` rebuilds only
kwbox. The first world build takes about an hour on 128 cores; later
builds are incremental.

`scripts/mkroot.sh` makes the initrd from kwbox (all names are links in
`/bin`; `/sbin`, `/usr/bin` and `/usr/sbin` link to it) and the test
programs. `scripts/mkdistro.sh` installs `FreeBSD-set-minimal` into a
root with `pkg` (as root on the build host), adds the configuration in
`distro/` (rc.conf, fstab, the pkg repositories, root logged in on the
console, and `rc.d/kwdata`, the writable layer) and makes `minimal.uzip`:
UFS with 4 KiB blocks, compressed by mkuzip with zstd. Boot it with

    scripts/kboot.sh --disk /Volumes/Optaine/fbsd-unkernel/distro/minimal.uzip:ro \
        --disk data.img --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip"

`data.img` is the data disk (`mkfile -n 4g data.img` makes a blank one):
`kwdata` formats a blank disk (4 KiB blocks) and mounts it on `/data`,
with `/root` and `/home` on it (nullfs) and `/etc`, `/usr/local` and
`/var` unions of the image's files and the changed ones (unionfs). Without
it `/var` is a tmpfs and nothing persists. `KB_NET=1` adds the network, for
`pkg install`; `scripts/test-pkg.sh` installs python3 and checks that it
persists across a reboot.

## Benchmark against qemu

`scripts/bench.sh` is a guest-side benchmark (POSIX sh, base tools only):
sha256 and xz for the CPU, 1-byte `dd` for syscalls, fork and exec of
`/usr/bin/true`, a pipe, untarring a tree of small files into a tmpfs, and
1500 MB written with fsync to the data disk on `/data`. Before the tests it
prints the kernel's `uname -v` and refuses a kernel with debugging
(INVARIANTS, WITNESS, DDB, ...; `kern.conftxt` and `kern.features`) or
with malloc options set.

It compares the same FreeBSD on two machines: unkernel under Node, and
FreeBSD/arm64 on `qemu-system-aarch64` with TCG (one CPU, 1 GiB, both):

    scripts/bench-unkernel.sh    # the distro image under kboot.sh
    scripts/mkbench-qemu.sh      # once per world: the qemu images
    scripts/bench-qemu.sh        # the same image on qemu (brew's qemu)
    scripts/bench-compare.sh     # the side-by-side table

The qemu side runs `bench/UNKERNEL-ARM64`, UNKERNEL's options built for
arm64 with qemu virt's devices (the file lists the differences), from the
same tree and with the same world's toolchain, loader and distro image
(`mkbench-qemu.sh` changes only fstab, rc.conf, ttys and gettytab for qemu's device
names and serial console); run `mkworld.sh` and `mkdistro.sh` first. Each
run boots with a fresh blank data disk and a small disk carrying
`bench.sh`, times the boot (to the kernel banner and to the root prompt)
on the host and writes `results.txt` under
`/Volumes/Optaine/fbsd-unkernel/bench/<side>-<date>/` (`<side>-latest`
is the last run). The results stay there, not in the repository.
