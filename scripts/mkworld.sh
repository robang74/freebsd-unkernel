#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the FreeBSD/arm64 user space (16-CURRENT) from the same freebsd-src
# tree as the kernel, on the build host, and package it as pkgbase packages
# (world and set packages; no arm64 kernel), and build kwbox, the base
# shell (rescue/kwbox). The packages are a local repository on the build
# host, which mkdistro.sh installs an image from; kwbox comes back as
# /Volumes/Optaine/fbsd-unkernel/kwbox.tar, which mkroot.sh uses.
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

# Steps (MKW_STEPS, comma-separated; default all): world builds world and
# its pkgbase packages; kwbox builds the base shell (rescue/kwbox) in the
# world's build environment and copies it back as kwbox.tar.
STEPS=${MKW_STEPS:-world,kwbox}
# User space only: no lib32, compiler, debug files or other-target LLVM;
# production malloc (CURRENT defaults to the debugging one, which is slow).
# Incremental (WITHOUT_CLEAN). kwbox's crunched programs have build-time
# helpers (sh's mknodes, ...) that the build-tools stage must build for
# the host, as it does for rescue: LOCAL_TOOL_DIRS.
if ! $SSH "$HOST" sh -s -- "$STEPS" "$@" > "$LOG" 2>&1 <<'EOT'
set -eu
STEPS=$1
shift
# Physical path: make names object directories after getcwd().
B=$(cd "$HOME/fbsd-unkernel/world" && pwd -P)
cd "$B/src"
export MAKEOBJDIRPREFIX=$B/obj
ARGS="TARGET=arm64 TARGET_ARCH=aarch64 WITHOUT_LIB32=yes \
    WITHOUT_TOOLCHAIN=yes WITHOUT_DEBUG_FILES=yes WITHOUT_LLVM_TARGET_ALL=yes \
    WITH_MALLOC_PRODUCTION=yes WITHOUT_CLEAN=yes \
    LOCAL_TOOL_DIRS=rescue/kwbox REPODIR=$B/repo"
case ",$STEPS," in *,world,*)
	# kwbox's host build tools come from this build's build-tools stage;
	# never let an earlier cross-built copy stand in for them.
	rm -rf "$MAKEOBJDIRPREFIX$B/src/arm64.aarch64/rescue/kwbox"
	make -j"$(sysctl -n hw.ncpu)" $ARGS "$@" buildworld
	rm -rf "$B/repo"
	# One version for all packages (the default is a timestamp per make).
	V=16.snap$(date -u +%Y%m%d%H%M%S)
	make $ARGS PKG_VERSION=$V "$@" stage-packages-world
	make $ARGS PKG_VERSION=$V "$@" create-packages-world
	# The top-level Makefile does not pass this target on.
	make -f Makefile.inc1 $ARGS PKG_VERSION=$V "$@" create-packages-sets
	# The catalogue pkg(8) reads (unsigned: a local repository).
	pkg repo -q "$B/repo/FreeBSD:16:aarch64/$V"
	ln -sfn "$V" "$B/repo/FreeBSD:16:aarch64/latest"
	echo "repo: $B/repo"
	;;
esac
case ",$STEPS," in *,kwbox,*)
	# Built inside the world's build environment; the tree is laid out
	# here (the binary and a hard link per name in its LINKS list), since
	# install(1) there does not run unprivileged.
	cat > "$B/kwbox-build.sh" <<'EOS'
set -eu
cd rescue/kwbox
make obj
make -j8 all
R=$KWBOX_ROOT
rm -rf "$R"
mkdir -p "$R/bin"
cp "$(make -V .OBJDIR)/kwbox" "$R/bin/kwbox"
/usr/bin/strip "$R/bin/kwbox"
set -- $(make -V LINKS)
while [ $# -ge 2 ]; do
	[ "$2" = /bin/kwbox ] || ln -f "$R/bin/kwbox" "$R$2"
	shift 2
done
EOS
	KWBOX_ROOT=$B/kwbox-root make $ARGS "$@" buildenv \
	    BUILDENV_SHELL="sh $B/kwbox-build.sh"
	tar -cf "$B/kwbox.tar" -C "$B/kwbox-root" bin
	ls -l "$B/kwbox-root/bin/kwbox"
	ls "$B/kwbox-root/bin" | wc -l
	;;
esac
EOT
then
	tail -20 "$LOG"
	exit 1
fi
case ",$STEPS," in *,kwbox,*)
	rsync -a -e "$SSH" "$HOST:fbsd-unkernel/world/kwbox.tar" \
	    /Volumes/Optaine/fbsd-unkernel/kwbox.tar
	;;
esac
tail -3 "$LOG"
