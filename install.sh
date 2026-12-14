#!/usr/bin/env bash
# =============================================================================
# Biometric Capacity Monitor - installer for one Orange Pi (Ubuntu/Debian/Armbian)
#
# Installs to /opt/biometric-capacity-monitor and schedules:
#   - a Telegram report (daily or weekly)
#   - a quiet alert check every 6 hours (messages only when something is wrong)
#
# The device IP and site name come from this site's ms-dtr-pooler .env
# (DTR_DEVICE_IP, DTR_SITECODE), so you normally only give the Telegram details:
#
#   sudo ./install.sh --bot-token 123456:ABC-DEF --chat-id 123456789 \
#        --schedule daily --time 07:00
#
# Options:
#   --env PATH           Pooler .env (default: ~/ms-dtr-pooler-v2/.env of the sudo user,
#                        then /home/orangepi/ms-dtr-pooler-v2/.env)
#   --site NAME          Override the name in messages (default: DTR_SITECODE)
#   --devices LIST       Override the devices: comma-separated "ip" or "ip=Name".
#                        Only needed if DTR_DEVICE_IP is blank or not the device to watch.
#   --bot-token TOKEN    Telegram bot token (from @BotFather)
#   --chat-id ID         Telegram chat / group ID
#   --schedule S         daily (default) or weekly
#   --time HH:MM         Report time, device-local clock (default 07:00)
#   --weekday N          For weekly: 0=Sun 1=Mon ... 6=Sat (default 1)
#   --alert-every H      Hours between alert checks; 0 turns them off (default 6)
#   --dir PATH           Install folder (default /opt/biometric-capacity-monitor)
#   --node PATH          Node binary to use (default: auto-detect)
#
# Production install: no test run and no test message.
# Anything you leave out is asked for, or kept from an existing install.
# Re-running the installer updates the script and keeps your devices.json.
# =============================================================================
set -euo pipefail

INSTALL_DIR=/opt/biometric-capacity-monitor
ENV_FILE=""; SITE=""; DEVICES=""; SCHEDULE="daily"; TIME="07:00"; WEEKDAY=1; ALERT_EVERY=6
BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"; CHAT_ID="${TELEGRAM_CHAT_ID:-}"; NODE_BIN=""
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() { sed -n '2,34p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --env)         ENV_FILE="$2"; shift 2 ;;
    --site)        SITE="$2"; shift 2 ;;
    --devices)     DEVICES="$2"; shift 2 ;;
    --bot-token)   BOT_TOKEN="$2"; shift 2 ;;
    --chat-id)     CHAT_ID="$2"; shift 2 ;;
    --schedule)    SCHEDULE="$2"; shift 2 ;;
    --time)        TIME="$2"; shift 2 ;;
    --weekday)     WEEKDAY="$2"; shift 2 ;;
    --alert-every) ALERT_EVERY="$2"; shift 2 ;;
    --dir)         INSTALL_DIR="$2"; shift 2 ;;
    --node)        NODE_BIN="$2"; shift 2 ;;
    -h|--help)     usage 0 ;;
    *) echo "Unknown option: $1"; usage 1 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "Please run with sudo:  sudo $0 $*"; exit 1; }
case "$SCHEDULE" in daily|weekly) ;; *) echo "--schedule must be daily or weekly"; exit 1 ;; esac
[[ "$TIME" =~ ^([01]?[0-9]|2[0-3]):([0-5][0-9])$ ]] || { echo "--time must be HH:MM (24h)"; exit 1; }
HOUR=$((10#${BASH_REMATCH[1]})); MIN=$((10#${BASH_REMATCH[2]}))
[[ "$WEEKDAY" =~ ^[0-6]$ ]] || { echo "--weekday must be 0-6"; exit 1; }
[[ "$ALERT_EVERY" =~ ^[0-9]+$ ]] || { echo "--alert-every must be a number of hours"; exit 1; }

RUN_USER="${SUDO_USER:-root}"
CONFIG="$INSTALL_DIR/devices.json"
LOG="$INSTALL_DIR/monitor.log"
step() { echo; echo "==> $*"; }

# --- 1. Node.js -------------------------------------------------------------
step "Checking Node.js"
[ -n "$NODE_BIN" ] || NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] && [ -d "/home/$RUN_USER/.nvm/versions/node" ]; then
  NODE_BIN="$(ls -d /home/"$RUN_USER"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1 || true)"
fi
if [ -z "$NODE_BIN" ]; then
  echo "    Node.js not found, installing from apt..."
  apt-get update -qq && apt-get install -y -qq nodejs npm
  NODE_BIN="$(command -v node)"
fi
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 12 ] || { echo "    Node $("$NODE_BIN" -v) is too old; need 12 or newer."; exit 1; }
NODE_DIR="$(dirname "$NODE_BIN")"
NPM_BIN="$NODE_DIR/npm"
[ -x "$NPM_BIN" ] || NPM_BIN="$(command -v npm || true)"
if [ -z "$NPM_BIN" ]; then apt-get install -y -qq npm; NPM_BIN="$(command -v npm)"; fi
echo "    node $("$NODE_BIN" -v) at $NODE_BIN"

if ! command -v cron >/dev/null 2>&1; then
  echo "    cron not found, installing..."
  apt-get install -y -qq cron
fi
systemctl enable --now cron >/dev/null 2>&1 || true

# --- 2. Files ---------------------------------------------------------------
step "Copying files to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
for f in monitor.js package.json devices.example.json README.md; do
  if [ -f "$SRC_DIR/$f" ]; then cp "$SRC_DIR/$f" "$INSTALL_DIR/"; fi
done
chown -R "$RUN_USER": "$INSTALL_DIR"

step "Installing node-zklib"
sudo -u "$RUN_USER" env PATH="$NODE_DIR:$PATH" HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)" \
  bash -c "cd '$INSTALL_DIR' && '$NPM_BIN' install --production --no-audit --no-fund --loglevel=error"

# --- 3. Config --------------------------------------------------------------
step "Finding this site's ms-dtr-pooler .env"
RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"
if [ -z "$ENV_FILE" ]; then
  for f in "$RUN_HOME/ms-dtr-pooler-v2/.env" /home/orangepi/ms-dtr-pooler-v2/.env; do
    if [ -f "$f" ]; then ENV_FILE="$f"; break; fi
  done
fi
ENV_IP=""; ENV_SITE=""
if [ -n "$ENV_FILE" ]; then
  [ -f "$ENV_FILE" ] || { echo "    Not found: $ENV_FILE"; exit 1; }
  ENV_FILE="$(readlink -f "$ENV_FILE")"
  ENV_IP="$(sed -n 's/^[[:space:]]*DTR_DEVICE_IP[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | tail -1 | tr -d "\"'\r" | xargs)"
  ENV_SITE="$(sed -n 's/^[[:space:]]*DTR_SITECODE[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | tail -1 | tr -d "\"'\r" | xargs)"
  echo "    $ENV_FILE"
  echo "    DTR_DEVICE_IP=${ENV_IP:-(blank)}   DTR_SITECODE=${ENV_SITE:-(blank)}"
else
  echo "    No pooler .env found (looked in $RUN_HOME/ms-dtr-pooler-v2 and /home/orangepi/ms-dtr-pooler-v2)."
fi

HAS_DEVICES=no
[ -n "$DEVICES" ] && HAS_DEVICES=yes
[ -n "$ENV_IP" ] && HAS_DEVICES=yes
if [ -f "$CONFIG" ] && grep -q '"ip"' "$CONFIG"; then HAS_DEVICES=yes; fi
if [ "$HAS_DEVICES" = no ]; then
  if [ -n "$ENV_FILE" ]; then
    echo "    DTR_DEVICE_IP is blank: this site's devices push by ADMS only, so there is"
    echo "    nothing to read on port 4370. If a device here does accept connections,"
    echo "    re-run with --devices \"192.168.x.x=Name\"."
  else
    echo "    Re-run with --env /path/to/ms-dtr-pooler-v2/.env  or  --devices \"192.168.x.x=Name\"."
  fi
  exit 1
fi

step "Writing $CONFIG"
if [ -t 0 ]; then
  [ -n "$BOT_TOKEN" ] || [ -f "$CONFIG" ] || read -rp "    Telegram bot token: " BOT_TOKEN
  [ -n "$CHAT_ID" ]   || [ -f "$CONFIG" ] || read -rp "    Telegram chat ID: " CHAT_ID
fi

ENV_FILE="$ENV_FILE" SITE="$SITE" DEVICES="$DEVICES" BOT_TOKEN="$BOT_TOKEN" CHAT_ID="$CHAT_ID" CONFIG="$CONFIG" "$NODE_BIN" -e '
const fs = require("fs"); const e = process.env;
const c = fs.existsSync(e.CONFIG) ? JSON.parse(fs.readFileSync(e.CONFIG, "utf8")) : {
  thresholds: { warn: 80, crit: 90 }, timeoutMs: 10000, historyFile: "capacity-history.csv", telegram: {},
};
if (e.ENV_FILE) c.envFile = e.ENV_FILE;
if (e.SITE) c.site = e.SITE;
if (e.DEVICES) {
  const old = c.devices || [];
  c.devices = e.DEVICES.split(",").map((s) => s.trim()).filter(Boolean).map((entry, i) => {
    const [ip, ...rest] = entry.split("=");
    const name = rest.join("=").trim();
    const prev = old.find((d) => d.ip === ip.trim()) || {};
    return Object.assign({ port: 4370 }, prev, { ip: ip.trim(), name: name || prev.name || "Device " + (i + 1) });
  });
}
c.telegram = c.telegram || {};
if (e.BOT_TOKEN) c.telegram.botToken = e.BOT_TOKEN;
if (e.CHAT_ID) c.telegram.chatId = e.CHAT_ID;
c.historyFile = c.historyFile || "capacity-history.csv";
fs.writeFileSync(e.CONFIG, JSON.stringify(c, null, 2) + "\n");
const devs = c.devices && c.devices.length ? c.devices.map((d) => d.name + " " + d.ip).join(", ") : "from pooler .env (DTR_DEVICE_IP)";
console.log("    site: " + (c.site || "from pooler .env (DTR_SITECODE)") + "; devices: " + devs);
console.log("    telegram: " + (c.telegram.botToken && c.telegram.chatId ? "configured" : "NOT configured"));
'
chown "$RUN_USER": "$CONFIG"
chmod 600 "$CONFIG"   # holds the bot token

# --- 4. Schedule ------------------------------------------------------------
step "Scheduling with cron"
if [ "$SCHEDULE" = weekly ]; then DOW="$WEEKDAY"; else DOW="*"; fi
CRON_FILE=/etc/cron.d/biometric-capacity-monitor
{
  echo "# Installed by biometric-capacity-monitor/install.sh"
  echo "SHELL=/bin/bash"
  echo "# $SCHEDULE Telegram report"
  echo "$MIN $HOUR * * $DOW $RUN_USER cd $INSTALL_DIR && $NODE_BIN monitor.js --report >> $LOG 2>&1"
  if [ "$ALERT_EVERY" -gt 0 ]; then
    echo "# alert check: sends only when a device is WARNING/CRITICAL/OFFLINE or recovers"
    echo "17 */$ALERT_EVERY * * * $RUN_USER cd $INSTALL_DIR && $NODE_BIN monitor.js >> $LOG 2>&1"
  fi
} > "$CRON_FILE"
chmod 644 "$CRON_FILE"
sed 's/^/    /' "$CRON_FILE"

cat > /etc/logrotate.d/biometric-capacity-monitor <<EOF
$LOG {
  weekly
  rotate 4
  compress
  missingok
  notifempty
  copytruncate
}
EOF

TZ_NOW="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo unknown)"
echo "    Times use this Orange Pi's clock: timezone $TZ_NOW, now $(date '+%Y-%m-%d %H:%M')"
if [ "$TZ_NOW" = "Etc/UTC" ] || [ "$TZ_NOW" = "UTC" ]; then
  echo "    !! Timezone is UTC, so $TIME here is not $TIME Philippine time. To fix:"
  echo "         sudo timedatectl set-timezone Asia/Manila && sudo systemctl restart cron"
fi

echo
echo "Done. Installed to $INSTALL_DIR; first report at the next scheduled time."
echo "  Config: $CONFIG"
echo "  Log:    $LOG"
