#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the distro image: FreeBSD-set-minimal from the packages mkworld.sh
# built (16-CURRENT, our tree) installed on the build host into a root,
# configured for a read-only root on unkernel (tmpfs /tmp and /var, root
# autologin on the kwcons console), made into UFS with page-sized blocks
# (every buffer one page; docs/design-kva.md) and compressed with mkuzip
# (zstd; geom_uzip decompresses on demand).
#   scripts/mkdistro.sh   -> /Volumes/Optaine/fbsd-unkernel/distro/minimal.uzip
# Boot it from a kwblk disk:
#   scripts/kboot.sh --disk .../minimal.uzip:ro \
#       --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip"
# pkg and makefs run as root (sudo) on the build host, in
# ~/fbsd-unkernel/world only.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$TOP/scripts/local.env" ] && . "$TOP/scripts/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
OUT=/Volumes/Optaine/fbsd-unkernel/distro
LOG=/Volumes/Optaine/fbsd-unkernel/logs/mkdistro.log
mkdir -p "$OUT" "$(dirname "$LOG")"

if ! $SSH "$HOST" sh -s > "$LOG" 2>&1 <<'EOT'
set -eu
B=$HOME/fbsd-unkernel/world
R=$B/distro-root
P=$B/distro-pkg
# pkgbase installs some files immutable (schg).
[ -d "$R" ] && sudo chflags -R noschg "$R"
sudo rm -rf "$R" "$P" "$B/minimal.ufs" "$B/minimal.uzip"
sudo mkdir -p "$R" "$P/repos" "$P/db" "$P/cache"
# Our own packages, from a local directory: nothing to verify against.
sudo sh -c "cat > $P/repos/local.conf" <<EOR
local: {
  url: "file://$B/repo/\${ABI}/latest",
  signature_type: "none",
  enabled: yes
}
EOR
sudo pkg -o ABI=FreeBSD:16:aarch64 -o REPOS_DIR="$P/repos" \
    -o PKG_DBDIR="$P/db" -o PKG_CACHEDIR="$P/cache" \
    -o IGNORE_OSVERSION=yes -o ASSUME_ALWAYS_YES=yes \
    -r "$R" install -r local FreeBSD-set-minimal

sudo sh -c "cat > $R/etc/fstab" <<'EOF2'
# The root is a read-only image (geom_uzip on kwblk0); /tmp and /var are
# memory (rc populates /var).
/dev/kwblk0.uzip	/	ufs	ro	0	0
tmpfs			/tmp	tmpfs	rw,mode=1777	0	0
tmpfs			/var	tmpfs	rw	0	0
EOF2
sudo sh -c "cat > $R/etc/rc.conf" <<'EOF2'
hostname="freebsd-unkernel"
ifconfig_kwnet0="SYNCDHCP"
root_rw_mount="NO"
sendmail_enable="NONE"
cron_enable="NO"
dumpdev="NO"
entropy_boot_file="NO"
entropy_file="NO"
update_motd="NO"
EOF2
sudo sh -c "cat > $R/etc/ttys" <<'EOF2'
# The system console is unkernel's (kwcons); root logs in automatically.
console	none				unknown	off secure
kwcons	"/usr/libexec/getty al.Pc"	xterm	on  secure
EOF2
# dhclient writes resolv.conf through the link, onto the tmpfs /var.
sudo ln -sf ../var/run/resolv.conf "$R/etc/resolv.conf"

cd "$B"
sudo makefs -t ffs -B little -Z -o version=2,bsize=4096,fsize=4096 \
    -o label=kwroot,minfree=0 -b 10% minimal.ufs "$R"
sudo mkuzip -A zstd -C 9 -s 65536 -o minimal.uzip minimal.ufs
sudo chown "$(id -u)" minimal.uzip
sudo du -sh "$R"
ls -l minimal.uzip
EOT
then
	tail -20 "$LOG"
	exit 1
fi
rsync -a -e "$SSH" "$HOST:fbsd-unkernel/world/minimal.uzip" "$OUT/"
tail -3 "$LOG"
