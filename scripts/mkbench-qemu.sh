#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the qemu side of the benchmark on the build host, from the same
# tree and world as the unkernel side:
#  - the arm64 kernel UNKERNEL-ARM64 (bench/UNKERNEL-ARM64: UNKERNEL's
#    options with qemu virt's devices), built in mkworld.sh's tree and
#    object directory with its toolchain;
#  - boot.img: GPT with an ESP holding the world's loader.efi and a UFS
#    /boot (the world's /boot and that kernel), whose loader.conf mounts
#    the root from the second disk, vtbd1.uzip, and sets kern.hz to
#    1000, as on unkernel (arm64 picks 100 on a hypervisor it knows);
#  - root.uzip: the distro image mkdistro.sh made (minimal.ufs), with
#    four files changed for qemu: fstab (root on vtbd1.uzip), rc.conf
#    (the data disk is vtbd2; no kwtty), ttys and gettytab (root
#    autologin on the serial console ttyu0, 3wire, instead of kwcons);
#    compressed as minimal.uzip.
#   scripts/mkbench-qemu.sh   -> /Volumes/Optaine/fbsd-unkernel/bench/qemu/
# Run mkworld.sh and mkdistro.sh first; this refuses a world whose source
# differs from freebsd-src. The image is modified as root (sudo mdconfig
# and mount) on the build host, in ~/fbsd-unkernel/bench only.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$TOP/scripts/local.env" ] && . "$TOP/scripts/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
SRC=$(cd "${KB_SRC:-$TOP/freebsd-src}" && pwd)
OUT=/Volumes/Optaine/fbsd-unkernel/bench/qemu
LOG=/Volumes/Optaine/fbsd-unkernel/logs/mkbench-qemu.log
mkdir -p "$OUT" "$(dirname "$LOG")"

# The world's source must be this tree (mkworld.sh copies it there).
DIFF=$(rsync -anc --delete --exclude=.git -e "$SSH" --out-format='%n' \
    "$SRC/" "$HOST:fbsd-unkernel/world/src/")
DIFF=$(echo "$DIFF" | grep -v '/$' || true)
if [ -n "$DIFF" ]; then
	echo "the world's source differs from $SRC (run mkworld.sh):" >&2
	echo "$DIFF" | head -20 >&2
	exit 1
fi
REV=$(git -C "$SRC" rev-parse --short=12 HEAD)
[ -z "$(git -C "$SRC" status --porcelain)" ] || REV="$REV-dirty"

$SSH "$HOST" mkdir -p fbsd-unkernel/bench/conf
rsync -a -e "$SSH" "$TOP/bench/UNKERNEL-ARM64" "$HOST:fbsd-unkernel/bench/conf/"
if ! $SSH "$HOST" sh -s > "$LOG" 2>&1 <<'EOT'
set -eu
B=$(cd "$HOME/fbsd-unkernel/world" && pwd -P)
Q=$(cd "$HOME/fbsd-unkernel/bench" && pwd -P)
R=$B/distro-root
W=$Q/work
MD=
cleanup()
{
	[ -z "$MD" ] || { sudo umount "$W/mnt" 2> /dev/null || true;
	    sudo mdconfig -d -u "$MD" || true; }
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM PIPE

# The kernel, with the world's toolchain and make arguments (mkworld.sh);
# trap.c's CFLAGS: see bench/UNKERNEL-ARM64.
cd "$B/src"
export MAKEOBJDIRPREFIX=$B/obj
make -j"$(sysctl -n hw.ncpu)" TARGET=arm64 TARGET_ARCH=aarch64 \
    WITHOUT_LIB32=yes WITHOUT_TOOLCHAIN=yes WITHOUT_DEBUG_FILES=yes \
    WITHOUT_LLVM_TARGET_ALL=yes WITH_MALLOC_PRODUCTION=yes \
    WITHOUT_CLEAN=yes KERNCONFDIR="$Q/conf" KERNCONF=UNKERNEL-ARM64 \
    CFLAGS.trap.c="-include sys/param.h -include sys/uio.h" buildkernel
K=$MAKEOBJDIRPREFIX$B/src/arm64.aarch64/sys/UNKERNEL-ARM64/kernel

rm -rf "$W"
mkdir -p "$W/boot-root/boot/kernel" "$W/esp/EFI/BOOT" "$W/mnt"
cp -R "$R/boot/." "$W/boot-root/boot/"
install -m 555 "$K" "$W/boot-root/boot/kernel/kernel"
cat > "$W/boot-root/boot/loader.conf" <<'EOF'
autoboot_delay="0"
kern.hz="1000"
beastie_disable="YES"
vfs.root.mountfrom="ufs:/dev/vtbd1.uzip"
EOF
cp "$R/boot/loader.efi" "$W/esp/EFI/BOOT/BOOTAA64.EFI"
makefs -t msdos -o fat_type=16 -o sectors_per_cluster=1 \
    -o volume_label=EFISYS -s 32m "$W/esp.img" "$W/esp"
makefs -t ffs -B little -o version=2 -b 10% "$W/boot.ufs" "$W/boot-root"
mkimg -s gpt -p efi:="$W/esp.img" -p freebsd-ufs:="$W/boot.ufs" \
    -o "$Q/boot.img"

sudo cp "$B/minimal.ufs" "$W/root.ufs"
sudo chown "$(id -u)" "$W/root.ufs"
MD=$(sudo mdconfig -a -t vnode -f "$W/root.ufs")
MD=${MD#md}
sudo mount -o rw "/dev/md$MD" "$W/mnt"
E=$W/mnt/etc
sudo sed -i '' 's,^/dev/kwblk0\.uzip,/dev/vtbd1.uzip,' "$E/fstab"
printf '%s\n' 'kwdata_dev="/dev/vtbd2"' 'kwtty_enable="NO"' |
    sudo tee -a "$E/rc.conf" > /dev/null
sudo sed -i '' 's,^\(kwcons.*\)on \(.*secure\)$,\1off\2,' "$E/ttys"
echo 'ttyu0	"/usr/libexec/getty al.3wire"	vt100	on  secure' |
    sudo tee -a "$E/ttys" > /dev/null
# 3wire (no carrier) as FreeBSD's serial consoles, with autologin.
printf 'al.3wire:\\\n\t:al=root:tc=3wire:\n' | sudo tee -a "$E/gettytab" > /dev/null
grep -q '^/dev/vtbd1.uzip' "$E/fstab"
grep -q '^kwcons.*off' "$E/ttys"
sudo umount "$W/mnt"
sudo mdconfig -d -u "$MD"
MD=
mkuzip -A zstd -C 9 -s 65536 -o "$Q/root.uzip" "$W/root.ufs"
rm -rf "$W"
ls -l "$Q/boot.img" "$Q/root.uzip"
EOT
then
	tail -20 "$LOG"
	exit 1
fi
rsync -a -e "$SSH" "$HOST:fbsd-unkernel/bench/boot.img" \
    "$HOST:fbsd-unkernel/bench/root.uzip" "$OUT/"
echo "freebsd-src $REV (kernel, world, loader)" > "$OUT/BUILD"
tail -3 "$LOG"
