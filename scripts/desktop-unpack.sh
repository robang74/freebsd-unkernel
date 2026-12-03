# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The build host's side of the desktop image's baked set (PLAN.md section
# 3.15): shell functions sent ahead of the script that uses them on
# `ssh HOST sh -s` (scripts/mkdesktop.sh, scripts/test-desktop-unpack.sh).
# The build guest writes the baked set as one tar stream to a blank disk;
# the stream is untrusted input to root here. Only bsdtar reads it, without
# -P, so libarchive refuses absolute names, `..' and extraction through a
# symlink, and a symlink in the stream stays a symlink; mtree input reads
# nothing of the host's file system (mtree:checkfs is off). File flags,
# ACLs and extended attributes are dropped. desktop_unpack extracts into an
# empty directory and then checks that it holds only the baked set; the
# image tree gets the same stream only after that check passed. Both live
# in a directory only root can enter (mkdesktop.sh), since the stream sets
# owners and modes, setuid bits included.

# desktop_extract STREAM DIR: extract the stream into DIR, as root.
desktop_extract()
{
	sudo bsdtar -x -p -f "$1" --numeric-owner --no-fflags --no-acls \
	    --no-xattrs -C "$2"
}

# desktop_unpack STREAM DIR: extract the stream into the empty directory
# DIR and fail unless DIR holds only the baked set: usr/local and the
# package database (any type below them), fontconfig's cache, directories
# in /var, the account files and usr/lib/kw-packages as regular files, and
# the directories that hold them. Device nodes, FIFOs and sockets are
# refused everywhere, and so are files over 4 GiB (a sparse entry can
# claim any size). The stream must be a tar (ustar or pax), not one of the
# other formats or filters libarchive reads; and it must not name DIR
# itself or the directories above the baked set (usr, usr/lib, etc, var),
# which keep the owner and mode extraction gives them.
desktop_unpack()
{
	local d bad f m

	d=$2
	if [ "$(dd if="$1" bs=1 skip=257 count=5 2>/dev/null)" != ustar ]; then
		echo "desktop_unpack: not a tar stream"
		return 1
	fi
	if ! desktop_extract "$1" "$d"; then
		echo "desktop_unpack: bsdtar failed"
		return 1
	fi
	bad=$(sudo find "$d" -mindepth 1 \( \! \( \
	    \( -type d \( -path "$d/usr" -o -path "$d/usr/lib" -o \
	        -path "$d/etc" -o -path "$d/var" -o -path "$d/var/*" -o \
	        -path "$d/usr/local" -o -path "$d/usr/local/*" \) \) -o \
	    \( \( -type f -o -type l \) \( -path "$d/usr/local/*" -o \
	        -path "$d/var/db/pkg/*" -o -path "$d/var/db/fontconfig/*" \) \) -o \
	    \( -type f \( -path "$d/usr/lib/kw-packages" -o \
	        -path "$d/etc/master.passwd" -o -path "$d/etc/passwd" -o \
	        -path "$d/etc/group" -o -path "$d/etc/pwd.db" -o \
	        -path "$d/etc/spwd.db" -o -path "$d/etc/shells" \) \) \
	    \) -o -type f -size +4G \) -print)
	if [ -n "$bad" ]; then
		echo "desktop_unpack: outside the baked set:"
		printf '%s\n' "$bad" | head -20
		return 1
	fi
	for f in . usr usr/lib etc var; do
		m=755
		[ "$f" != . ] || m=700
		if sudo test -e "$d/$f" &&
		    [ "$(sudo stat -f '%Lp %u %g' "$d/$f")" != "$m 0 0" ]; then
			echo "desktop_unpack: the stream sets $f's owner or mode"
			return 1
		fi
	done
	for f in var/db/pkg/repos var/db/pkg/local.sqlite-wal \
	    var/db/pkg/local.sqlite-shm; do
		if sudo test -e "$d/$f" -o -L "$d/$f"; then
			echo "desktop_unpack: the stream has $f"
			return 1
		fi
	done
	for f in usr/lib/kw-packages var/db/pkg/local.sqlite \
	    usr/local/sbin/pkg; do
		if ! sudo test -f "$d/$f"; then
			echo "desktop_unpack: the stream has no $f"
			return 1
		fi
	done
}
