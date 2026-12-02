#!/bin/sh
#
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Install or update the Wisp relay on an Ubuntu host over ssh:
#
#   deploy/wisp/setup.sh user@host [origin]
#
# WISP_BUDGET_TB (default 15) is the month's outgoing traffic budget in TB
# (10^12 bytes); WISP_BUDGET_IF (default eth0) the interface it counts.
#
# The host name for the certificate is WISP_HOST, or else the ssh host. The
# origin defaults to the page's (scripts/deploy-pages.sh PAGES_DOMAIN).
# Idempotent: run again to update the relay, the firewall table or the
# nginx configuration. Needs sudo on the host.

set -eu

TARGET=${1:?usage: setup.sh user@host [origin]}
ORIGIN=${2:-https://freebsd.deglitch.com}
HOST=${WISP_HOST:-${TARGET#*@}}
# Checked before anything changes: a wrong name would leave nginx serving
# only port 80 when certbot fails.
case "${HOST}" in
*.*[a-zA-Z]*) ;;
*)	echo "setup.sh: '${HOST}' is not a DNS name; set WISP_HOST" >&2
	exit 2 ;;
esac
BUDGET=$(( ${WISP_BUDGET_TB:-15} * 1000000000000 ))
BUDGET_IF=${WISP_BUDGET_IF:-eth0}
D=$(cd "$(dirname "$0")" && pwd)
SSH="ssh ${WISP_SSH_OPTS:-} ${TARGET}"

# Stage the files on the host.
STAGE=$(${SSH} mktemp -d)
tar -C "$D" -cf - app/server.mjs app/package.json app/package-lock.json \
    wisp.nft wisp.service wisp-firewall.service nginx.conf \
    wisp-budget.sh wisp-budget.service wisp-budget.timer |
    ${SSH} tar -C "${STAGE}" -xf -

${SSH} sudo sh -s "${STAGE}" "${HOST}" "${ORIGIN}" "${BUDGET}" "${BUDGET_IF}" <<'REMOTE'
set -eu
S=$1 HOST=$2 ORIGIN=$3 BUDGET=$4 BUDGET_IF=$5
export DEBIAN_FRONTEND=noninteractive

apt-get update -qq < /dev/null
apt-get install -y -qq nodejs npm nginx certbot nftables vnstat \
    < /dev/null > /dev/null
systemctl enable -q --now vnstat.service

# The firewall first: the relay never runs without it.
id wisp > /dev/null 2>&1 ||
    useradd --system --home-dir /nonexistent --no-create-home \
    --shell /usr/sbin/nologin wisp
install -d -m 755 /etc/wisp
install -m 644 "$S/wisp.nft" /etc/wisp/wisp.nft
printf 'WISP_ORIGINS=%s\n' "$ORIGIN" > /etc/wisp/wisp.env
printf 'WISP_BUDGET_BYTES=%s\nWISP_BUDGET_IF=%s\n' "$BUDGET" "$BUDGET_IF" \
    > /etc/wisp/budget.env
install -m 755 "$S/wisp-budget.sh" /usr/local/sbin/wisp-budget
install -m 644 "$S/wisp-budget.service" "$S/wisp-budget.timer" \
    /etc/systemd/system/
# The relay may not reach this host's own addresses (IPv4, and its IPv6 /64).
ADDRS=$(ip -o addr show scope global | awk '
    $3 == "inet" { sub("/.*", "", $4); printf "%s/32 ", $4 }
    $3 == "inet6" { split($4, a, "/"); printf "%s/64 ", a[1] }')
[ -n "$ADDRS" ]
install -m 644 "$S/wisp-firewall.service" /etc/systemd/system/
sed "s|@HOST_ADDRS@|$ADDRS|" "$S/wisp.service" \
    > /etc/systemd/system/wisp.service
systemctl daemon-reload
systemctl enable -q wisp-firewall.service
systemctl restart wisp-firewall.service

# The relay: owned by root, read-only to wisp.
install -d -m 755 /opt/wisp
install -m 644 "$S/app/server.mjs" "$S/app/package.json" \
    "$S/app/package-lock.json" /opt/wisp/
(cd /opt/wisp && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    --loglevel=error < /dev/null)

# nginx: port 80 for the challenge, then the certificate, then TLS.
install -d -m 755 /var/www/letsencrypt
rm -f /etc/nginx/sites-enabled/default
sed -i 's/^\([[:space:]]*\)server_tokens build;/\1server_tokens off;/' \
    /etc/nginx/nginx.conf
sed -e "s|@WISP_HOST@|$HOST|g" -e "s|@WISP_ORIGIN@|$ORIGIN|g" \
    "$S/nginx.conf" > /etc/nginx/conf.d/wisp.conf
if [ ! -e "/etc/letsencrypt/live/$HOST/fullchain.pem" ]; then
	nginx -t -q
	systemctl reload-or-restart nginx
	certbot certonly -q --non-interactive --agree-tos \
	    --register-unsafely-without-email --webroot \
	    -w /var/www/letsencrypt -d "$HOST" < /dev/null
fi
install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nsystemctl reload nginx\n' \
    > /etc/letsencrypt/renewal-hooks/deploy/nginx
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/nginx
sed -i -e 's|^#TLS ||' -e 's|^#TLS$||' /etc/nginx/conf.d/wisp.conf
nginx -t -q
systemctl reload-or-restart nginx

systemctl enable -q --now wisp-budget.timer
systemctl enable -q wisp.service
systemctl restart wisp.service
rm -rf "$S"
sleep 3
systemctl is-active wisp.service wisp-firewall.service nginx
REMOTE
