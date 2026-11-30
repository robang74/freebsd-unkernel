#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Boot the last kernel scripts/kbuild.sh built under unkernel's Node host.
#   scripts/kboot.sh [unkernel cli options...]   e.g. --timeout 20
# Environment: KB_NAME, KB_HOST as for kbuild.sh. The kernel is copied to
# /Volumes/Optaine/fbsd-unkernel/kernel-$KB_NAME.wasm; the console output
# goes to stdout. KB_INITRD is the initrd (the root image; default none).
set -eu
HOST=${KB_HOST:-build-host}
NAME=${KB_NAME:-main}
SSH="ssh -i $HOME/.ssh/id_build_host -o IdentitiesOnly=yes -o BatchMode=yes"
OUT=/Volumes/Optaine/fbsd-unkernel/kernel-$NAME.wasm
UNKERNEL=$(cd "$(dirname "$0")/../unkernel" && pwd)
rsync -a -e "$SSH" "$HOST:fbsd-unkernel/$NAME/obj/UNKERNEL/kernel.full" "$OUT"
exec node "$UNKERNEL/js/cli.ts" --kernel "$OUT" \
    --initrd "${KB_INITRD:-none}" --no-net "$@"
