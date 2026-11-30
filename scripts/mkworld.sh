#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the FreeBSD/arm64 user space (16-CURRENT) from the same freebsd-src
# tree as the kernel, on the build host, and package it as pkgbase packages
# (world and set packages; no arm64 kernel). The result is a local package
# repository on the build host, which mkdistro.sh installs an image from.
#   scripts/mkworld.sh [make args...]
# Environment: KB_SRC, KB_HOST, KB_SSH_KEY as for kbuild.sh (local.env).
# The log is /Volumes/Optaine/fbsd-unkernel/logs/mkworld.log.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$TOP/scripts/local.env" ] && . "$TOP/scripts/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
SRC=$(cd "${KB_SRC:-$TOP/freebsd-src}" && pwd)
LOG=/Volumes/Optaine/fbsd-unkernel/logs/mkworld.log
mkdir -p "$(dirname "$LOG")"

# The whole tree (world needs more than sys/), without git metadata.
$SSH "$HOST" mkdir -p fbsd-unkernel/world/src
rsync -a --delete --exclude=.git -e "$SSH" "$SRC/" "$HOST:fbsd-unkernel/world/src/"

# User space only: no lib32, compiler, debug files or other-target LLVM;
# production malloc (CURRENT defaults to the debugging one, which is slow).
$SSH "$HOST" sh -s -- "$@" > "$LOG" 2>&1 <<'EOT'
set -eu
B=$HOME/fbsd-unkernel/world
cd "$B/src"
export MAKEOBJDIRPREFIX=$B/obj
ARGS="TARGET=arm64 TARGET_ARCH=aarch64 WITHOUT_LIB32=yes \
    WITHOUT_TOOLCHAIN=yes WITHOUT_DEBUG_FILES=yes WITHOUT_LLVM_TARGET_ALL=yes \
    WITH_MALLOC_PRODUCTION=yes \
    REPODIR=$B/repo"
make -j"$(sysctl -n hw.ncpu)" $ARGS "$@" buildworld
rm -rf "$B/repo"
make $ARGS "$@" stage-packages-world
make $ARGS "$@" create-packages-world create-packages-sets
echo "repo: $B/repo"
find "$B/repo" -name 'FreeBSD-set-minimal-[0-9]*' | head -1
EOT
tail -3 "$LOG"
