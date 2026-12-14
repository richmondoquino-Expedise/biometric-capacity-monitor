# Biometric Capacity Monitor

Checks ZKTeco-compatible biometric devices (port 4370) for how many **users**, **fingerprints**, **faces** and **attendance logs** they hold, compares that with the device's capacity, and reports to **Telegram**: a daily or weekly report, plus an alert when a device nears full or goes offline.

```
📊 Biometric capacity report
🏢 Main Office · 12/14/2026, 7:00:00 AM
1 OK  (warn ≥80%, crit ≥90%)

✅ Main Entrance (192.168.0.194)
    Users: 200 / 2,000 (10%)
    Logs: 28,829 / 100,000 (28.8%)
    Fingers: 333 / 2,000 (16.7%)
    Faces: 22 / 1,500 (1.5%)
    📈 +1,729 logs in 10.0 days (~173/day) · 80% in ~10 months
```

The trend line appears once the history file has a day or more of data.

**No extra settings per site.** Each Orange Pi already has `ms-dtr-pooler-v2/.env`. The monitor reads the device IP from `DTR_DEVICE_IP` and the site name from `DTR_SITECODE` there, every time it runs, so changing the IP in the pooler's `.env` also changes it here. It looks in `/home/orangepi/ms-dtr-pooler-v2/.env` (or `--env /path/.env`).

## 1. Create the Telegram bot (once)

1. In Telegram, open **@BotFather**, send `/newbot`, follow the prompts. Copy the **bot token**.
2. Send any message to your new bot (or add it to a group and send a message there).
3. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and find `"chat":{"id": ...}`. That number is the **chat ID** (group IDs start with `-`).

## 2. Install on all Orange Pis from this laptop

```bash
cp telegram.example.env telegram.env   && nano telegram.env   # token, chat ID, schedule
cp pis.example.conf pis.conf           && nano pis.conf       # one line per Orange Pi
./deploy-all.sh
```

`pis.conf` is just one SSH target per line:

```
orangepi@100.64.0.11
orangepi@100.64.0.12
```

Add `| site name | ip=Name` after a target only to override that Pi's pooler `.env`.

For each Pi it copies the files over SSH and runs `install.sh` with sudo (asks for the Pi's password). Run `./deploy-all.sh orangepi@100.64.0.11` to do only one Pi. Re-running it updates the script and keeps each Pi's settings.

## Or install on one Orange Pi by hand

Copy the folder to the Pi, then on the Pi:

```bash
sudo ./install.sh --bot-token 123456:ABC-DEF --chat-id 123456789 \
  --schedule weekly --weekday 1 --time 07:00
```

It finds the pooler `.env`, shows the `DTR_DEVICE_IP` and `DTR_SITECODE` it found, and uses them.

`sudo ./install.sh --help` lists every option. Leave options out and it asks.

What the installer sets up on each Pi:

| | |
|---|---|
| Files | `/opt/biometric-capacity-monitor/` |
| Device IP, site | the existing `ms-dtr-pooler-v2/.env` (read only, never changed) |
| Settings | `/opt/biometric-capacity-monitor/devices.json`: Telegram token, thresholds, path to the pooler `.env` (readable only by the owner) |
| Schedule | `/etc/cron.d/biometric-capacity-monitor` |
| Log | `/opt/biometric-capacity-monitor/monitor.log` (rotated weekly) |
| History | `/opt/biometric-capacity-monitor/capacity-history.csv` |

**Check the Pi's timezone.** Cron uses the Pi's clock. If the installer warns that the timezone is UTC, run `sudo timedatectl set-timezone Asia/Manila && sudo systemctl restart cron`.

## What gets sent, and when

- **Report** (daily or weekly, at `--time`): every device, always sent.
- **Alert check** (every 6 hours): sends only when a device becomes WARNING / CRITICAL / OFFLINE, repeats once a day while the problem lasts, and sends a "back to OK" message when it clears. Change with `--alert-every 12`, or `--alert-every 0` to turn off.

## Running it yourself

```bash
cd /opt/biometric-capacity-monitor
node monitor.js --no-notify          # just look
node monitor.js --report --dry-run   # show the Telegram message without sending
node monitor.js --report             # send the report now
node monitor.js --test-telegram      # check the bot token / chat ID
node monitor.js --ip 192.168.0.194   # one device, no config needed
node monitor.js --json               # for other tools
```

| Flag | Meaning |
|---|---|
| `--config <file>` | Settings file (default `devices.json` next to the script) |
| `--env <file>` | Pooler `.env` to read `DTR_DEVICE_IP` / `DTR_SITECODE` from |
| `--report` | Always send the full report |
| `--dry-run` | Print the message instead of sending; history not written |
| `--no-notify` | Send nothing |
| `--warn <pct>` `--crit <pct>` | Thresholds (default 80 / 90) |
| `--site <name>` | Name in the message (default: from config, else hostname) |
| `--history <file>` | History CSV (default from config) |
| `--timeout <ms>` | Per-device timeout (default 10000) |

Exit codes: `0` OK, `1` warning, `2` critical, `3` a device was unreachable.

## Notes

- **`DTR_DEVICE_IP` is blank** on sites where every device pushes by ADMS. There is nothing to read on port 4370 there, and the installer says so and stops. If a device at that site does accept connections, install with `--devices "192.168.x.x=Name"`.
- **Nicer device names**: add `"deviceNames": { "192.168.0.194": "Main Entrance" }` to `devices.json`. Otherwise the device is called "Biometric".
- **No node-zklib patch needed**: the pooler's patch fixes log downloads; this monitor only asks the device for its counts.
- **Capacity shows `n/a`**: the firmware didn't report it. Add it to that device in `devices.json`: `"capacity": { "logs": 100000, "users": 3000 }`.
- **Clash with the DTR pooler**: a device handles one connection well. If `ms-dtr-pooler` pulls logs at the same minute, one may time out. The alert check runs at minute 17 to stay clear of round times.
- **Push-only devices** (ADMS mode, some MB460 Plus setups) may have port 4370 closed and show as OFFLINE.
- **Read-only**: the script never clears logs or deletes users. When a device nears full, back up and clear logs from the device or your attendance software.
- Needs Node 12 or newer. The installer uses the Pi's existing Node and installs it from apt only if none is found.
