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
(`/Volumes/Optaine/fbsd-unkernel/kernel-main.wasm`) and the root from
`mkroot.sh`, boots single-user and answers init's shell prompt. `npx vite
build` in `web/` makes a static site in `web/dist/` with both images
copied in (the kernel stripped of DWARF, about 4 MB). The site is
relative, so it works under any path, and needs no special headers: any
static host serving `.wasm` as `application/wasm` (GitHub Pages does).
