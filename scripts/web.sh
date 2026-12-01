#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Serve the boot page (web/): the kernel boots in the browser on unkernel's
# SDK, multi-user on the minimal image. Serves the last kernel kboot.sh fetched
# and the root from mkdistro.sh (FBSD_KERNEL and FBSD_ROOT override them).
#   scripts/web.sh [--port N]      then open http://localhost:5173/
# Needs a browser with JSPI and memory64 (Chrome or Edge 137+).
set -eu
cd "$(dirname "$0")/../web"
[ -d node_modules ] || npm install
exec npx vite "$@"
