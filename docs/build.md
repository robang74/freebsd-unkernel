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
xterm.js console. It serves the kernel `kboot.sh` last fetched
(`/Volumes/Optaine/fbsd-unkernel/kernel-main.wasm`) and the minimal
image from `mkdistro.sh` as a read-only disk, read lazily with HTTP range
requests, and boots multi-user to a root shell. `npx vite build` in
`web/` makes a static site in `web/dist/` with both images copied in (the
kernel stripped of DWARF, about 4 MB). The site is relative, so it works
under any path, and needs no special headers: any static host serving
`.wasm` as `application/wasm` and answering range requests (GitHub Pages
does).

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
with `/usr/local`, `/root`, `/home` and `/var` on it (nullfs) and `/etc`
a union of the image's files and the changed ones (unionfs). Without it
`/var` is a tmpfs and nothing persists. `KB_NET=1` adds the network, for
`pkg install`; `scripts/test-pkg.sh` installs python3 and checks that it
persists across a reboot.
