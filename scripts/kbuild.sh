#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the FreeBSD wasm kernel on p620 from this Mac's freebsd-src tree.
#   scripts/kbuild.sh [make args...]   sync sys/, run config, run make
# Output: the remote build log is copied to $LOGDIR/kbuild.log.
set -eu
HOST=${KB_HOST:-build-host}
SSH="ssh -i $HOME/.ssh/id_build_host -o IdentitiesOnly=yes -o BatchMode=yes"
SRC=$(cd "$(dirname "$0")/../freebsd-src" && pwd)
LOGDIR=${LOGDIR:-/Volumes/Optaine/fbsd-unkernel/logs}
mkdir -p "$LOGDIR"
rsync -a --delete -R -e "$SSH" "$SRC/./sys" "$SRC/./share/mk" "$HOST:fbsd-unkernel/src/"
$SSH "$HOST" sh -s -- "$@" > "$LOGDIR/kbuild.log" 2>&1 <<'REMOTE'
set -e
L=/usr/local/llvm23/bin
mkdir -p ~/fbsd-unkernel/obj
cd ~/fbsd-unkernel/src/sys/wasm/conf
config -d ~/fbsd-unkernel/obj/UNKERNEL UNKERNEL
cd ~/fbsd-unkernel/obj/UNKERNEL
export MACHINE=wasm MACHINE_ARCH=wasm64 MACHINE_CPUARCH=wasm
make -m ~/fbsd-unkernel/src/share/mk -j64 -k MACHINE=wasm MACHINE_ARCH=wasm64 MACHINE_CPUARCH=wasm \
    CC=$L/clang COMPILER_TYPE=clang COMPILER_VERSION=230103 \
    LD=$L/ld.lld WASM_LD=$L/wasm-ld NM=$L/llvm-nm OBJCOPY=$L/llvm-objcopy \
    SIZE=$L/llvm-size WITHOUT_CTF=1 NO_CTF=1 "$@"
REMOTE
