#!/usr/bin/env node
'use strict';

/**
 * Biometric Capacity Monitor
 * --------------------------
 * Connects to ZKTeco-compatible biometric devices (port 4370), reads how many
 * users, fingerprints, faces and attendance logs are stored, compares them to
 * the device's capacity, and reports to Telegram when a device is close to full.
 *
 * Devices: read from the site's ms-dtr-pooler .env (DTR_DEVICE_IP, DTR_SITECODE),
 * found at /home/orangepi/ms-dtr-pooler-v2/.env or set with "envFile" / --env.
 * A "devices" list in devices.json overrides it.
 *
 * Usage:
 *   node monitor.js                      # check devices; alert Telegram only if something is wrong
 *   node monitor.js --report             # always send the full report to Telegram (daily/weekly cron)
 *   node monitor.js --dry-run --report   # print the Telegram message instead of sending it
 *   node monitor.js --test-telegram      # send a test message and exit
 *   node monitor.js --ip 192.168.1.201   # quick one-off check of one device
 *   node monitor.js --env /path/to/.env  # use a specific pooler .env
 *   node monitor.js --json               # machine-readable output
 *   node monitor.js --warn 75 --crit 90  # override thresholds
 *   node monitor.js --no-notify          # never send anything
 *
 * Exit codes (cron / Nagios friendly):
 *   0 = all OK, 1 = WARNING, 2 = CRITICAL, 3 = a device was unreachable
 *
 * Works on Node 12+ (no fetch needed), so it runs on older Orange Pi images.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const ZKLib = require('node-zklib');

const CMD_GET_FREE_SIZES = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- CLI / config
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else { args[key] = next; i++; }
  }
  return args;
}

/** Reads KEY=VALUE lines from a dotenv file (the ms-dtr-pooler .env). */
function readEnvFile(file) {
  const out = {};
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    let val = line.slice(eq + 1).trim();
    if (/^(["']).*\1$/.test(val)) val = val.slice(1, -1);
    else val = val.replace(/\s+#.*$/, '');
    out[line.slice(0, eq).trim()] = val;
  }
  return out;
}

// Where the DTR pooler usually lives on an Orange Pi.
const POOLER_ENV_CANDIDATES = [
  '/home/orangepi/ms-dtr-pooler-v2/.env',
  path.join(os.homedir(), 'ms-dtr-pooler-v2', '.env'),
];

function loadConfig(args) {
  const cfgPath = path.resolve(args.config || path.join(__dirname, 'devices.json'));
  const cfgDir = path.dirname(cfgPath);
  let cfg = {};
  if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));

  // The site's existing pooler .env supplies the device IP (DTR_DEVICE_IP) and
  // site name (DTR_SITECODE), so they are not typed in a second place.
  let envPath = null;
  const explicitEnv = args.env || cfg.envFile;
  if (explicitEnv) {
    envPath = path.resolve(args.env ? process.cwd() : cfgDir, explicitEnv);
    if (!fs.existsSync(envPath)) { console.error(`Pooler .env not found: ${envPath}`); process.exit(3); }
  } else {
    envPath = POOLER_ENV_CANDIDATES.find((p) => fs.existsSync(p)) || null;
  }
  const env = envPath ? readEnvFile(envPath) : {};
  cfg.envPath = envPath;

  if (args.ip) cfg.devices = [{ name: args.name || args.ip, ip: args.ip, port: Number(args.port) || 4370 }];
  else if ((!cfg.devices || cfg.devices.length === 0) && env.DTR_DEVICE_IP) {
    const ips = env.DTR_DEVICE_IP.split(',').map((s) => s.trim()).filter(Boolean);
    const names = cfg.deviceNames || {};
    cfg.devices = ips.map((ip, i) => ({ name: names[ip] || (ips.length > 1 ? `Biometric ${i + 1}` : 'Biometric'), ip, port: 4370 }));
  }

  if ((!cfg.devices || cfg.devices.length === 0) && !args['test-telegram']) {
    if (envPath && !env.DTR_DEVICE_IP) {
      console.error(`DTR_DEVICE_IP is blank in ${envPath}.\nThis site's devices push by ADMS only, so there is nothing to read on port 4370.\nAdd "devices" to ${cfgPath} if a device here does accept connections.`);
    } else {
      console.error(`No devices found.\nExpected DTR_DEVICE_IP in the pooler .env (looked in: ${explicitEnv || POOLER_ENV_CANDIDATES.join(', ')}),\nor "devices" in ${cfgPath}, or use --ip <address>.`);
    }
    process.exit(3);
  }

  cfg.thresholds = Object.assign({ warn: 80, crit: 90 }, cfg.thresholds);
  if (args.warn) cfg.thresholds.warn = Number(args.warn);
  if (args.crit) cfg.thresholds.crit = Number(args.crit);
  cfg.timeoutMs = Number(args.timeout || cfg.timeoutMs || 10000);
  cfg.site = args.site || cfg.site || env.DTR_SITECODE || os.hostname();
  cfg.json = Boolean(args.json);
  cfg.mode = args.report ? 'report' : 'alert';
  cfg.notify = !args['no-notify'];
  cfg.dryRun = Boolean(args['dry-run']);

  if (args.history) cfg.historyFile = path.resolve(args.history);
  else if (cfg.historyFile) cfg.historyFile = path.resolve(cfgDir, cfg.historyFile);
  cfg.stateFile = path.join(cfgDir, '.alert-state.json');

  cfg.telegram = Object.assign({}, cfg.telegram);
  if (!cfg.telegram.botToken && env.TELEGRAM_BOT_TOKEN) cfg.telegram.botToken = env.TELEGRAM_BOT_TOKEN;
  if (!cfg.telegram.chatId && env.TELEGRAM_CHAT_ID) cfg.telegram.chatId = env.TELEGRAM_CHAT_ID;
  if (process.env.TELEGRAM_BOT_TOKEN) cfg.telegram.botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (process.env.TELEGRAM_CHAT_ID) cfg.telegram.chatId = process.env.TELEGRAM_CHAT_ID;
  cfg.webhookUrl = process.env.ALERT_WEBHOOK_URL || cfg.webhookUrl;
  return cfg;
}

// ---------------------------------------------------------------- device I/O
function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(t));
}

/** node-zklib prints chatter such as "ok tcp" with console.log; keep it out of our output. */
async function quietly(fn) {
  const saved = { log: console.log, info: console.info, warn: console.warn };
  console.log = console.info = console.warn = () => {};
  try { return await fn(); } finally { Object.assign(console, saved); }
}

/**
 * The CMD_GET_FREE_SIZES reply is an 8-byte command header followed by
 * little-endian int32 fields (same layout pyzk uses).
 */
function parseFreeSizes(buf) {
  const p = buf.subarray(8);
  const int = (n) => (p.length >= (n + 1) * 4 ? p.readInt32LE(n * 4) : null);
  return {
    users: int(4),
    fingers: int(6),
    records: int(8),
    cards: int(12),
    fingerCapacity: int(14),
    userCapacity: int(15),
    recordCapacity: int(16),
    faces: int(20),
    faceCapacity: int(22),
  };
}

async function readDevice(dev, timeoutMs) {
  const port = dev.port || 4370;
  const zk = new ZKLib(dev.ip, port, timeoutMs, 4000);
  try {
    await withTimeout(zk.createSocket(), timeoutMs, 'connect');

    let sizes;
    try {
      const transport = zk.connectionType === 'udp' ? zk.zklibUdp : zk.zklibTcp;
      const buf = await withTimeout(transport.executeCmd(CMD_GET_FREE_SIZES, ''), timeoutMs, 'read');
      sizes = parseFreeSizes(buf);
    } catch (_) {
      // Fallback: the library's own call (users, records and record capacity only).
      const info = await withTimeout(zk.getInfo(), timeoutMs, 'getInfo');
      sizes = { users: info.userCounts, records: info.logCounts, recordCapacity: info.logCapacity };
    }
    return sizes;
  } finally {
    try { await zk.disconnect(); } catch (_) { /* ignore */ }
  }
}

// node-zklib throws ZKError objects shaped { err, ip, command } instead of Errors.
function errorText(e) {
  if (!e) return 'Unknown error';
  const inner = e.err || e;
  const msg = inner.message || inner.code || (typeof inner === 'string' ? inner : JSON.stringify(inner));
  return e.command ? `${msg} (during ${e.command})` : msg;
}

// ---------------------------------------------------------------- evaluation
const RANK = { OK: 0, OFFLINE: 1, WARNING: 2, CRITICAL: 3 };
const EXIT = { OK: 0, WARNING: 1, CRITICAL: 2, OFFLINE: 3 };

function metric(count, deviceCap, overrideCap, th) {
  const capacity = overrideCap || (deviceCap > 0 ? deviceCap : null);
  if (count == null) return null;
  const pct = capacity ? (count / capacity) * 100 : null;
  let status = 'OK';
  if (pct != null && pct >= th.crit) status = 'CRITICAL';
  else if (pct != null && pct >= th.warn) status = 'WARNING';
  return { count, capacity, pct: pct == null ? null : Math.round(pct * 10) / 10, status };
}

function evaluate(dev, sizes, th) {
  const cap = dev.capacity || {};
  const m = {
    users: metric(sizes.users, sizes.userCapacity, cap.users, th),
    logs: metric(sizes.records, sizes.recordCapacity, cap.logs, th),
    fingers: metric(sizes.fingers, sizes.fingerCapacity, cap.fingers, th),
    faces: sizes.faces ? metric(sizes.faces, sizes.faceCapacity, cap.faces, th) : null,
  };
  let status = 'OK';
  for (const v of Object.values(m)) if (v && RANK[v.status] > RANK[status]) status = v.status;
  return { metrics: m, status };
}

// ---------------------------------------------------------------- history & growth
const HISTORY_HEADER = 'timestamp,name,ip,status,users,user_cap,logs,log_cap,fingers,finger_cap\n';

/** Returns { ip: [{ ts, logs }, ...] } from the CSV history, oldest first. */
function readHistory(file) {
  const byIp = {};
  if (!file || !fs.existsSync(file)) return byIp;
  for (const line of fs.readFileSync(file, 'utf8').split('\n').slice(1)) {
    const m = line.match(/^([^,]+),("(?:[^"\\]|\\.)*"|[^,]*),(.*)$/);
    if (!m) continue;
    const rest = m[3].split(','); // ip,status,users,user_cap,logs,...
    const ts = Date.parse(m[1]);
    const logs = rest[4] === '' || rest[4] === undefined ? NaN : Number(rest[4]);
    if (isNaN(ts) || isNaN(logs)) continue;
    (byIp[rest[0]] = byIp[rest[0]] || []).push({ ts, logs });
  }
  return byIp;
}

/** Average log growth over the last 30 days (since the last time logs were cleared). */
function growth(rows, logs, capacity, th) {
  if (!rows || rows.length === 0 || logs == null) return null;
  if (logs < rows[rows.length - 1].logs) return { cleared: true };
  let start = 0;
  for (let i = 1; i < rows.length; i++) if (rows[i].logs < rows[i - 1].logs) start = i;
  const now = Date.now();
  const usable = rows.slice(start);
  const base = usable.find((r) => now - r.ts <= 30 * DAY_MS) || usable[usable.length - 1];
  const days = (now - base.ts) / DAY_MS;
  if (days < 0.04) return null; // under an hour of data: too little to say
  const added = logs - base.logs;
  const perDay = added / days;
  const out = { added, days, perDay };
  if (capacity && perDay > 0) {
    out.daysToWarn = Math.max(0, (capacity * th.warn / 100 - logs) / perDay);
    out.daysToFull = Math.max(0, (capacity - logs) / perDay);
  }
  return out;
}

function appendHistory(file, results) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, HISTORY_HEADER);
  const ts = new Date().toISOString();
  const rows = results.map((r) => {
    const m = r.metrics || {};
    const g = (k, f) => (m[k] && m[k][f] != null ? m[k][f] : '');
    return [ts, JSON.stringify(r.name), r.ip, r.status,
      g('users', 'count'), g('users', 'capacity'), g('logs', 'count'), g('logs', 'capacity'),
      g('fingers', 'count'), g('fingers', 'capacity')].join(',');
  });
  fs.appendFileSync(file, rows.join('\n') + '\n');
}

// ---------------------------------------------------------------- console output
function bar(pct, width = 20) {
  if (pct == null) return ' '.repeat(width);
  const filled = Math.min(width, Math.round((pct / 100) * width));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

const COLOR = process.stdout.isTTY
  ? { OK: '\x1b[32m', WARNING: '\x1b[33m', CRITICAL: '\x1b[31m', OFFLINE: '\x1b[35m', reset: '\x1b[0m' }
  : { OK: '', WARNING: '', CRITICAL: '', OFFLINE: '', reset: '' };

function fmtDays(d) {
  if (d < 1) return 'under a day';
  if (d < 60) return `${Math.round(d)} days`;
  if (d < 730) return `${Math.round(d / 30)} months`;
  return `${(d / 365).toFixed(1)} years`;
}

function growthText(g, th) {
  if (!g) return null;
  if (g.cleared) return 'logs were cleared since the last check';
  let s = `+${Math.round(g.added).toLocaleString()} logs in ${g.days.toFixed(1)} days (~${Math.round(g.perDay).toLocaleString()}/day)`;
  if (g.daysToWarn != null) s += g.daysToWarn > 0 ? ` · ${th.warn}% in ~${fmtDays(g.daysToWarn)}` : ` · full in ~${fmtDays(g.daysToFull)}`;
  return s;
}

function printHuman(cfg, results) {
  const th = cfg.thresholds;
  console.log(`\nBiometric capacity check — ${cfg.site} — ${new Date().toLocaleString()}   (warn ≥${th.warn}%, crit ≥${th.crit}%)\n`);
  for (const r of results) {
    const c = COLOR[r.status];
    console.log(`${c}[${r.status}]${COLOR.reset} ${r.name} (${r.ip})`);
    if (r.error) { console.log(`    ${r.error}\n`); continue; }
    for (const [label, v] of Object.entries(r.metrics)) {
      if (!v) continue;
      const cap = v.capacity ? v.capacity.toLocaleString() : '?';
      const pct = v.pct == null ? ' n/a ' : `${v.pct.toFixed(1).padStart(5)}%`;
      const mc = COLOR[v.status];
      console.log(`    ${label.padEnd(8)} ${String(v.count.toLocaleString()).padStart(9)} / ${cap.padEnd(9)} ${mc}${bar(v.pct)} ${pct}${COLOR.reset}`);
    }
    const gt = growthText(r.growth, th);
    if (gt) console.log(`    trend    ${gt}`);
    console.log('');
  }
}

// ---------------------------------------------------------------- notifications
const ICON = { OK: '✅', WARNING: '⚠️', CRITICAL: '🔴', OFFLINE: '❌' };
const LABEL = { users: 'Users', logs: 'Logs', fingers: 'Fingers', faces: 'Faces' };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function buildMessage(cfg, results, kind) {
  const th = cfg.thresholds;
  const title = {
    report: '📊 <b>Biometric capacity report</b>',
    alert: '⚠️ <b>Biometric capacity alert</b>',
    recovered: '✅ <b>Biometric devices back to OK</b>',
  }[kind];
  const counts = {};
  for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;
  const summary = Object.keys(counts).sort((a, b) => RANK[b] - RANK[a]).map((s) => `${counts[s]} ${s}`).join(' · ');

  const lines = [title, `🏢 ${esc(cfg.site)} · ${esc(new Date().toLocaleString())}`, `${summary}  (warn ≥${th.warn}%, crit ≥${th.crit}%)`, ''];
  const shown = kind === 'alert' ? results.filter((r) => r.status !== 'OK') : results;
  for (const r of shown) {
    lines.push(`${ICON[r.status]} <b>${esc(r.name)}</b> (${esc(r.ip)})`);
    if (r.error) lines.push(`    ${esc(r.error)}`);
    else {
      for (const [k, v] of Object.entries(r.metrics)) {
        if (!v) continue;
        const cap = v.capacity ? v.capacity.toLocaleString() : '?';
        const pct = v.pct == null ? '' : ` (${v.pct}%)`;
        const flag = v.status === 'OK' ? '' : ` ${ICON[v.status]}`;
        lines.push(`    ${LABEL[k]}: ${v.count.toLocaleString()} / ${cap}${pct}${flag}`);
      }
      const gt = growthText(r.growth, th);
      if (gt) lines.push(`    📈 ${esc(gt)}`);
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}

function postJson(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = Buffer.from(JSON.stringify(body));
    const req = (u.protocol === 'http:' ? http : https).request(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
      timeout: 15000,
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out }));
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

async function sendTelegram(tg, text) {
  const res = await postJson(`https://api.telegram.org/bot${tg.botToken}/sendMessage`, {
    chat_id: tg.chatId, text, parse_mode: 'HTML', disable_web_page_preview: true,
  });
  if (res.status !== 200) throw new Error(`Telegram replied ${res.status}: ${res.body.slice(0, 200)}`);
}

/** Sends to every configured channel. Returns true if at least one send worked. */
async function notify(cfg, text, results) {
  if (cfg.dryRun) { console.log('----- message (dry run, not sent) -----\n' + text + '\n---------------------------------------'); return false; }
  let ok = false;
  if (cfg.telegram.botToken && cfg.telegram.chatId) {
    try { await sendTelegram(cfg.telegram, text); ok = true; } catch (e) { console.error(`Telegram failed: ${e.message}`); }
  }
  if (cfg.webhookUrl) {
    const plain = text.replace(/<[^>]+>/g, '');
    try { await postJson(cfg.webhookUrl, { text: plain, content: plain, results }); ok = true; } catch (e) { console.error(`Webhook failed: ${e.message}`); }
  }
  if (!cfg.telegram.botToken && !cfg.webhookUrl) console.error('Nothing sent: no Telegram botToken/chatId or webhookUrl configured.');
  return ok;
}

/**
 * Alert mode only messages when something changes, so a 6-hourly check does not
 * repeat the same alert all day: new or changed problem → send now; same problem
 * → remind once every 24h; everything back to OK → send a "recovered" message.
 */
function readState(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return {}; } }

async function handleAlerts(cfg, results) {
  const signature = results.filter((r) => r.status !== 'OK').map((r) => `${r.ip}:${r.status}`).sort().join('|');
  const prev = readState(cfg.stateFile);
  const now = Date.now();
  let kind = null;
  if (signature && (signature !== prev.signature || now - (prev.sentAt || 0) >= DAY_MS)) kind = 'alert';
  else if (!signature && prev.signature) kind = 'recovered';
  if (!kind) return;
  const sent = await notify(cfg, buildMessage(cfg, results, kind), results);
  if (sent) fs.writeFileSync(cfg.stateFile, JSON.stringify({ signature, sentAt: now }));
}

// ---------------------------------------------------------------- main
(async () => {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig(args);
  const th = cfg.thresholds;

  if (args['test-telegram']) {
    const ok = await notify(cfg, `🔔 <b>Test from biometric capacity monitor</b>\n🏢 ${esc(cfg.site)} · ${esc(new Date().toLocaleString())}\nTelegram is set up correctly.`, []);
    console.log(ok ? 'Test message sent.' : 'Test message NOT sent.');
    process.exit(ok ? 0 : 3);
  }

  const devices = (cfg.devices || []).filter((d) => d.enabled !== false);
  if (devices.length === 0) { console.error('No devices configured.'); process.exit(3); }

  const history = readHistory(cfg.historyFile);
  const results = [];
  for (const dev of devices) { // one at a time: these devices dislike parallel sessions
    const base = { name: dev.name || dev.ip, ip: dev.ip };
    try {
      const sizes = await quietly(() => readDevice(dev, cfg.timeoutMs));
      const r = { ...base, ...evaluate(dev, sizes, th), raw: sizes };
      if (r.metrics.logs) r.growth = growth(history[dev.ip], r.metrics.logs.count, r.metrics.logs.capacity, th);
      results.push(r);
    } catch (e) {
      results.push({ ...base, status: 'OFFLINE', error: errorText(e) });
    }
  }

  if (cfg.json) console.log(JSON.stringify({ site: cfg.site, checkedAt: new Date().toISOString(), thresholds: th, results }, null, 2));
  else printHuman(cfg, results);

  if (cfg.historyFile && !cfg.dryRun) appendHistory(cfg.historyFile, results);

  if (cfg.notify) {
    if (cfg.mode === 'report') await notify(cfg, buildMessage(cfg, results, 'report'), results);
    else await handleAlerts(cfg, results);
  }

  let worst = 'OK';
  for (const r of results) if (RANK[r.status] > RANK[worst]) worst = r.status;
  process.exit(EXIT[worst]);
})().catch((e) => { console.error(e); process.exit(3); });
