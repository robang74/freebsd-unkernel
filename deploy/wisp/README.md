# The Wisp relay

The boot page's guest network: unkernel's TCP/IP stack in the page sends
each TCP connection over a WebSocket, in the Wisp protocol, to this relay,
which opens the real connection. It runs on a dedicated Ubuntu VM at
`wss://wisp.deglitch.com/`.

| File | What it is |
|---|---|
| `app/server.mjs` | the relay: [wisp-js](https://github.com/MercuryWorkshop/wisp-js) with this project's policy and limits (header comment) |
| `wisp.nft` | the host's nftables table: inbound 22/80/443 only; the relay user's outbound TCP only to public addresses on 80, 443, 22 (rate-limited) and 9418 |
| `wisp.service` | the relay's systemd unit: sandboxed, `IPAddressDeny` as a second filter, refuses to start without the table or over the budget |
| `wisp-firewall.service` | loads `wisp.nft` |
| `wisp-budget.{sh,service,timer}` | stops the relay when the month's outgoing traffic (vnstat) passes the budget, and starts it next month |
| `nginx.conf` | TLS, the origin check and per-client WebSocket limits |
| `setup.sh` | installs or updates all of it over ssh |

Install or update (idempotent; needs sudo on the host):

    deploy/wisp/setup.sh user@host [origin]

`WISP_HOST` overrides the certificate's name (needed when the ssh target
is an alias), `WISP_BUDGET_TB` the monthly budget (default 15), and
`WISP_SSH_OPTS` adds ssh options (a key). The Hetzner Cloud firewall in
front allows the same inbound ports as `wisp.nft`.

Limits: 2 WebSockets per client (IPv4 address or IPv6 /48) and 32 in
all; per WebSocket 16 streams, 8 connecting, 5 new a second, 2 MB/s each
way; 64 streams in all; 3 new ssh connections a minute to one address;
idle WebSockets close after 5 minutes. No destination is logged.
