#!/bin/sh
#
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# wisp-budget check|enforce: the relay's monthly traffic budget.  The
# provider bills outgoing traffic, so the budget is this month's
# transmitted bytes on the external interface as vnstat counts them
# (/etc/wisp/budget.env: WISP_BUDGET_BYTES, WISP_BUDGET_IF).
#
# check (wisp.service's ExecCondition): fails when the budget is spent, so
# the relay does not start, after a reboot either, and leaves the mark.
# enforce (wisp-budget.timer, every 10 minutes): over the budget, stops the
# relay and leaves the mark; under it (a new month), starts the relay again
# if the mark is there, and removes the mark once it runs.  The mark means
# "wanted, held back by the budget": a relay stopped by hand stays stopped.
# If vnstat has no data the budget is not enforced, and says so.

set -eu

. /etc/wisp/budget.env
MARK=/var/lib/wisp/over-budget

# This month's transmitted bytes; empty if vnstat has no data yet.
sent()
{
	vnstat --oneline b -i "${WISP_BUDGET_IF}" 2>/dev/null |
	    awk -F';' 'NF >= 11 { print $10 }'
}

over()
{
	tx=$(sent)
	if [ -z "${tx}" ]; then
		echo "wisp-budget: no traffic data from vnstat; not enforced" >&2
		return 1
	fi
	[ "${tx}" -ge "${WISP_BUDGET_BYTES}" ]
}

mark()
{
	mkdir -p "$(dirname "${MARK}")"
	touch "${MARK}"
}

case "${1:-}" in
check)
	if over; then
		echo "wisp-budget: ${tx} bytes sent this month, over ${WISP_BUDGET_BYTES}" >&2
		mark
		exit 1
	fi
	;;
enforce)
	if over; then
		if systemctl is-active -q wisp.service; then
			echo "wisp-budget: ${tx} bytes sent this month; stopping the relay"
			mark
			systemctl stop wisp.service
		fi
	elif [ -e "${MARK}" ]; then
		echo "wisp-budget: under the budget again; starting the relay"
		systemctl start wisp.service
		rm -f "${MARK}"
	fi
	;;
*)
	echo "usage: $0 check|enforce" >&2
	exit 2
	;;
esac
