#!/bin/bash
# Run on the Mac. Prints a ticket for the admin: for the very first login, and for when no device is left that could make one.
# --first: only if nobody can have been logged in yet.
set -euo pipefail
cd "$(dirname "$0")/.."
[ ! -f private/settings ] || . private/settings
HOST=${CB_HOST:?要写在 call-bridge/private/settings 里，格式见 call-bridge/settings.example}
IP=${CB_PUBLIC_IP:?要写在 call-bridge/private/settings 里，格式见 call-bridge/settings.example}

# As the user of the server, with the paths of callbridge.service.
ticket=$(ssh -o BatchMode=yes -o ConnectTimeout=15 "$HOST" "cd /opt/callbridge/server && umask 077 &&
  runuser -u callbridge -- env STATE_DIRECTORY=/var/lib/callbridge node --disable-warning=ExperimentalWarning ticket.js ${1-}")
[ -z "$ticket" ] || printf '\n  %s\n\n打开 https://%s ，用它登录。\n' "$ticket" "$IP"
