#!/usr/bin/env bash
# =============================================================================
# Install / update the monitor on every Orange Pi listed in pis.conf,
# from this laptop, over SSH (Tailscale IPs work fine).
#
#   ./deploy-all.sh                          # every Pi in pis.conf
#   ./deploy-all.sh orangepi@100.64.0.11     # only this one
#
# Settings:
#   pis.conf      one line per Pi (see pis.example.conf)
#   telegram.env  TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID, shared by all Pis
#                 optional: SCHEDULE=daily|weekly  TIME=07:00  WEEKDAY=1
# You will be asked for each Pi's sudo password unless you use SSH keys
# and passwordless sudo.
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")"

[ -f pis.conf ] || { echo "Create pis.conf first:  cp pis.example.conf pis.conf && nano pis.conf"; exit 1; }
[ -f telegram.env ] || { echo "Create telegram.env first:  cp telegram.example.env telegram.env && nano telegram.env"; exit 1; }
# shellcheck disable=SC1091
. ./telegram.env
: "${TELEGRAM_BOT_TOKEN:?Set TELEGRAM_BOT_TOKEN in telegram.env}"
: "${TELEGRAM_CHAT_ID:?Set TELEGRAM_CHAT_ID in telegram.env}"
SCHEDULE="${SCHEDULE:-daily}"; TIME="${TIME:-07:00}"; WEEKDAY="${WEEKDAY:-1}"
ONLY="${1:-}"
FILES=(monitor.js package.json devices.example.json install.sh README.md)

trim() { local s="$1"; s="${s#"${s%%[![:space:]]*}"}"; s="${s%"${s##*[![:space:]]}"}"; printf '%s' "$s"; }

ok=(); failed=()
while IFS='|' read -r host site devices <&3; do
  host="$(trim "$host")"; site="$(trim "${site:-}")"; devices="$(trim "${devices:-}")"
  [ -z "$host" ] && continue
  [[ "$host" == \#* ]] && continue
  [ -n "$ONLY" ] && [ "$host" != "$ONLY" ] && continue

  echo
  echo "================ $host ${site:+ ($site)} ================"
  # Device IP and site name come from the Pi's own ms-dtr-pooler .env unless overridden here.
  remote_cmd="cd ~/bcm-installer && sudo bash install.sh"
  [ -n "$site" ] && remote_cmd+=" --site $(printf %q "$site")"
  [ -n "$devices" ] && remote_cmd+=" --devices $(printf %q "$devices")"
  remote_cmd+=" --bot-token $(printf %q "$TELEGRAM_BOT_TOKEN") --chat-id $(printf %q "$TELEGRAM_CHAT_ID")"
  remote_cmd+=" --schedule $(printf %q "$SCHEDULE") --time $(printf %q "$TIME") --weekday $(printf %q "$WEEKDAY")"

  if tar czf - "${FILES[@]}" | ssh -o ConnectTimeout=10 "$host" 'rm -rf ~/bcm-installer && mkdir -p ~/bcm-installer && tar xzf - -C ~/bcm-installer' \
     && ssh -t -o ConnectTimeout=10 "$host" "$remote_cmd"; then
    ok+=("$host")
  else
    failed+=("$host")
  fi
done 3< pis.conf

echo
echo "Installed on: ${ok[*]:-none}"
if [ ${#failed[@]} -gt 0 ]; then echo "FAILED on:    ${failed[*]}"; exit 1; fi
