#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the FreeBSD wasm kernel on the FreeBSD build host (p620) from a
# freebsd-src tree on this Mac.
#   scripts/kbuild.sh [make args...]   sync sys/ and share/mk, config, make
# Environment:
#   KB_SRC     freebsd-src tree to build (default: ../freebsd-src)
#   KB_NAME    name of the remote tree and object directory (default: main),
#              so that several worktrees can build side by side
#   KB_HOST    build host (default: build-host)
#   KWEMU_LIB  wasm64 libkwemu.a to link (default:
#              /Volumes/Optaine/fbsd-unkernel/kwemu/libkwemu.a, copied out of
#              the unkernel-build container; see docs/build.md)
#   LOGDIR     where the build log goes (default:
#              /Volumes/Optaine/fbsd-unkernel/logs); it is $LOGDIR/kbuild-$KB_NAME.log
set -eu
HOST=${KB_HOST:-build-host}
NAME=${KB_NAME:-main}
SSH="ssh -i $HOME/.ssh/id_build_host -o IdentitiesOnly=yes -o BatchMode=yes"
SRC=$(cd "${KB_SRC:-$(dirname "$0")/../freebsd-src}" && pwd)
LOGDIR=${LOGDIR:-/Volumes/Optaine/fbsd-unkernel/logs}
LOG="$LOGDIR/kbuild-$NAME.log"
mkdir -p "$LOGDIR"
$SSH "$HOST" mkdir -p "fbsd-unkernel/$NAME/src" "fbsd-unkernel/$NAME/obj"
KWEMU_LIB=${KWEMU_LIB:-/Volumes/Optaine/fbsd-unkernel/kwemu/libkwemu.a}
rsync -a --delete -R -e "$SSH" "$SRC/./sys" "$SRC/./share/mk" \
    "$HOST:fbsd-unkernel/$NAME/src/"
rsync -a -e "$SSH" "$KWEMU_LIB" "$HOST:fbsd-unkernel/$NAME/libkwemu.a"
$SSH "$HOST" sh -s -- "$NAME" "$@" > "$LOG" 2>&1 <<'REMOTE'
set -e
NAME=$1
shift
L=/usr/local/llvm23/bin
B=~/fbsd-unkernel/$NAME
cd $B/src/sys/wasm/conf
config -d $B/obj/UNKERNEL UNKERNEL
cd $B/obj/UNKERNEL
make -m $B/src/share/mk -j64 -k MACHINE=wasm MACHINE_ARCH=wasm64 \
    MACHINE_CPUARCH=wasm CC=$L/clang COMPILER_TYPE=clang \
    COMPILER_VERSION=230103 LD=$L/ld.lld WASM_LD=$L/wasm-ld NM=$L/llvm-nm \
    OBJCOPY=$L/llvm-objcopy SIZE=$L/llvm-size WITHOUT_CTF=1 \
    KWEMU_LIB=$B/libkwemu.a "$@"
REMOTE
