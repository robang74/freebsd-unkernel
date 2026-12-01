#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Boot the last kernel scripts/kbuild.sh built under unkernel's Node host.
#   scripts/kboot.sh [unkernel cli options...]   e.g. --timeout 20
# Environment: KB_NAME, KB_CONF, KB_HOST, KB_SSH_KEY as for kbuild.sh. The kernel is copied to
# /Volumes/Optaine/fbsd-unkernel/kernel-$KB_NAME.wasm; the console output
# goes to stdout. KB_INITRD is the initrd (the root image; default none).
# KB_FETCH_ONLY=1 only copies the kernel. KB_NET=1 gives the guest the
# host's network (kwnet0: DHCP on 10.0.2.0/24, flows through host sockets).
set -eu
# Host settings (KB_HOST, KB_SSH_KEY) may live in the git-ignored
# scripts/local.env.
[ -f "$(dirname "$0")/local.env" ] && . "$(dirname "$0")/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
NAME=${KB_NAME:-main}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
OUT=/Volumes/Optaine/fbsd-unkernel/kernel-$NAME.wasm
UNKERNEL=$(cd "$(dirname "$0")/../unkernel" && pwd)
rsync -a -e "$SSH" \
    "$HOST:fbsd-unkernel/$NAME/obj/${KB_CONF:-UNKERNEL}/kernel.full" "$OUT"
[ -z "${KB_FETCH_ONLY:-}" ] || exit 0
NET=--no-net
[ -z "${KB_NET:-}" ] || NET=
exec node "$UNKERNEL/js/cli.ts" --kernel "$OUT" \
    --initrd "${KB_INITRD:-none}" $NET "$@"
