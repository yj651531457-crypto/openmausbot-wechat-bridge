import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { DATA_DIR, MEDIA_DIR, OUTBOX_DIR } from './config.js';

const CREDENTIALS_FILE = path.join(DATA_DIR, 'credentials.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LOCK_FILE = path.join(DATA_DIR, 'bridge.lock');
const LOG_FILE = path.join(DATA_DIR, 'bridge.log');
const LOG_BACKUP_FILE = path.join(DATA_DIR, 'bridge.log.1');
const EXPIRED_NOTICE_FILE = path.join(DATA_DIR, 'SESSION_EXPIRED.txt');

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_RECENT_MSG_IDS = 200;
const MAX_PENDING_PUSHES = 50;
const MAX_UNACK_PUSHES = 5;

export function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  fs.mkdirSync(OUTBOX_DIR, { recursive: true });
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireInstanceLock(lockFile = LOCK_FILE) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const payload = JSON.stringify({
    pid: process.pid,
    started_at: new Date().toISOString(),
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, payload, { flag: 'wx', encoding: 'utf8' });
      return {
        ok: true,
        lockFile,
        release() {
          try {
            if (!fs.existsSync(lockFile)) return;
            const current = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
            if (current?.pid === process.pid) {
              fs.unlinkSync(lockFile);
            }
          } catch {
            // Ignore lock cleanup failure on exit
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let holderPid = 0;
      try {
        const existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        holderPid = Number(existing?.pid) || 0;
      } catch {
        holderPid = 0;
      }
      if (holderPid > 0 && holderPid !== process.pid && isProcessAlive(holderPid)) {
        return { ok: false, holderPid, lockFile };
      }
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // Retry wx or fail on next attempt
      }
    }
  }

  return { ok: false, holderPid: 0, lockFile };
}

/**
 * Restrict file permissions to owner read/write (0600 on POSIX + icacls on Windows).
 */
export function lockFilePermissions(filePath) {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on platforms where chmod is limited
  }
  if (process.platform === 'win32') {
    const username = process.env.USERNAME;
    if (username) {
      try {
        execFileSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${username}:(R,W)`], {
          stdio: 'ignore',
        });
      } catch {
        // Best-effort ACL hardening
      }
    }
  }
}

function atomicWriteJson(filePath, data, lockPerms = false) {
  ensureDataDirs();
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (lockPerms) {
    lockFilePermissions(tmpPath);
  }
  fs.renameSync(tmpPath, filePath);
  if (lockPerms) {
    lockFilePermissions(filePath);
  }
}

export function loadCredentials() {
  if (!fs.existsSync(CREDENTIALS_FILE)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8'));
    if (!parsed?.bot_token || !parsed?.ilink_user_id) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveCredentials(creds) {
  const payload = {
    bot_token: creds.bot_token,
    baseurl: creds.baseurl,
    ilink_bot_id: creds.ilink_bot_id,
    ilink_user_id: creds.ilink_user_id,
    saved_at: new Date().toISOString(),
  };
  atomicWriteJson(CREDENTIALS_FILE, payload, true);
  return payload;
}

function defaultProactiveState() {
  return {
    enabled: true,
    last_user_msg_at: 0,
    last_wakeup_at: 0,
    last_proactive_sent_at: 0,
    next_checkin_at: 0,
    last_brief_day: '',
    today_day: '',
    today_sent_count: 0,
    unreplied_count: 0,
    proactive_thread_day: '',
    proactive_thread_id: '',
  };
}

function normalizeProactiveState(raw) {
  const d = defaultProactiveState();
  if (!raw || typeof raw !== 'object') return d;
  return {
    enabled: raw.enabled !== false,
    last_user_msg_at: typeof raw.last_user_msg_at === 'number' ? raw.last_user_msg_at : 0,
    last_wakeup_at: typeof raw.last_wakeup_at === 'number' ? raw.last_wakeup_at : 0,
    last_proactive_sent_at:
      typeof raw.last_proactive_sent_at === 'number' ? raw.last_proactive_sent_at : 0,
    next_checkin_at: typeof raw.next_checkin_at === 'number' ? raw.next_checkin_at : 0,
    last_brief_day: typeof raw.last_brief_day === 'string' ? raw.last_brief_day : '',
    today_day: typeof raw.today_day === 'string' ? raw.today_day : '',
    today_sent_count: typeof raw.today_sent_count === 'number' ? raw.today_sent_count : 0,
    unreplied_count: typeof raw.unreplied_count === 'number' ? raw.unreplied_count : 0,
    proactive_thread_day:
      typeof raw.proactive_thread_day === 'string' ? raw.proactive_thread_day : '',
    proactive_thread_id:
      typeof raw.proactive_thread_id === 'string' ? raw.proactive_thread_id : '',
  };
}

export function loadState() {
  const defaults = {
    get_updates_buf: '',
    context_token: '',
    boss_thread_id: '',
    wechat_thread_ids: [],
    recent_msg_ids: [],
    last_notif_at: 0,
    seen_notif_ids: [],
    pending_pushes: [],
    unacknowledged_pushes: [],
    token_send_count: 0,
    token_updated_at: 0,
    last_keepalive_at: 0,
    last_renewal_nudge_at: 0,
    proactive: defaultProactiveState(),
  };
  if (!fs.existsSync(STATE_FILE)) return defaults;
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return {
      get_updates_buf: typeof parsed.get_updates_buf === 'string' ? parsed.get_updates_buf : '',
      context_token: typeof parsed.context_token === 'string' ? parsed.context_token : '',
      boss_thread_id: typeof parsed.boss_thread_id === 'string' ? parsed.boss_thread_id : '',
      wechat_thread_ids: Array.isArray(parsed.wechat_thread_ids)
        ? parsed.wechat_thread_ids.filter((x) => typeof x === 'string' && x).slice(-5)
        : [],
      recent_msg_ids: Array.isArray(parsed.recent_msg_ids)
        ? parsed.recent_msg_ids.slice(-MAX_RECENT_MSG_IDS)
        : [],
      last_notif_at: typeof parsed.last_notif_at === 'number' ? parsed.last_notif_at : 0,
      seen_notif_ids: Array.isArray(parsed.seen_notif_ids)
        ? parsed.seen_notif_ids.slice(-MAX_RECENT_MSG_IDS)
        : [],
      pending_pushes: Array.isArray(parsed.pending_pushes)
        ? parsed.pending_pushes.slice(-MAX_PENDING_PUSHES)
        : [],
      unacknowledged_pushes: Array.isArray(parsed.unacknowledged_pushes)
        ? parsed.unacknowledged_pushes.slice(-MAX_UNACK_PUSHES)
        : [],
      token_send_count: typeof parsed.token_send_count === 'number' ? parsed.token_send_count : 0,
      token_updated_at: typeof parsed.token_updated_at === 'number' ? parsed.token_updated_at : 0,
      last_keepalive_at: typeof parsed.last_keepalive_at === 'number' ? parsed.last_keepalive_at : 0,
      last_renewal_nudge_at:
        typeof parsed.last_renewal_nudge_at === 'number' ? parsed.last_renewal_nudge_at : 0,
      proactive: normalizeProactiveState(parsed.proactive),
    };
  } catch {
    return defaults;
  }
}

export function saveState(state) {
  const normalized = {
    get_updates_buf: state.get_updates_buf || '',
    context_token: state.context_token || '',
    boss_thread_id: state.boss_thread_id || '',
    wechat_thread_ids: Array.isArray(state.wechat_thread_ids)
      ? state.wechat_thread_ids.filter((x) => typeof x === 'string' && x).slice(-5)
      : [],
    recent_msg_ids: Array.isArray(state.recent_msg_ids)
      ? state.recent_msg_ids.slice(-MAX_RECENT_MSG_IDS)
      : [],
    last_notif_at: typeof state.last_notif_at === 'number' ? state.last_notif_at : 0,
    seen_notif_ids: Array.isArray(state.seen_notif_ids)
      ? state.seen_notif_ids.slice(-MAX_RECENT_MSG_IDS)
      : [],
    pending_pushes: Array.isArray(state.pending_pushes)
      ? state.pending_pushes.slice(-MAX_PENDING_PUSHES)
      : [],
    unacknowledged_pushes: Array.isArray(state.unacknowledged_pushes)
      ? state.unacknowledged_pushes.slice(-MAX_UNACK_PUSHES)
      : [],
    token_send_count: typeof state.token_send_count === 'number' ? state.token_send_count : 0,
    token_updated_at: typeof state.token_updated_at === 'number' ? state.token_updated_at : 0,
    last_keepalive_at: typeof state.last_keepalive_at === 'number' ? state.last_keepalive_at : 0,
    last_renewal_nudge_at:
      typeof state.last_renewal_nudge_at === 'number' ? state.last_renewal_nudge_at : 0,
    proactive: normalizeProactiveState(state.proactive),
  };
  atomicWriteJson(STATE_FILE, normalized, false);
  return normalized;
}

export function enqueueOutboxMessage(outboxDir, { text = '', source = 'cli', attachments = [] }) {
  fs.mkdirSync(outboxDir, { recursive: true });
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const filePath = path.join(outboxDir, `${id}.json`);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const payload = {
    id,
    text: String(text || ''),
    source,
    attachments: Array.isArray(attachments) ? attachments : [],
    created_at: Date.now(),
  };
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
  return { id, filePath };
}

export function drainOutboxFiles(outboxDir) {
  if (!fs.existsSync(outboxDir)) return [];
  const files = fs
    .readdirSync(outboxDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const items = [];
  for (const name of files) {
    const full = path.join(outboxDir, name);
    try {
      const raw = fs.readFileSync(full, 'utf8');
      fs.unlinkSync(full);
      const parsed = JSON.parse(raw);
      const text = typeof parsed?.text === 'string' ? parsed.text.trim() : '';
      const attachments = Array.isArray(parsed?.attachments) ? parsed.attachments : [];
      if (text || attachments.length > 0) {
        items.push({
          id: parsed.id || name.replace(/\.json$/, ''),
          text,
          source: parsed.source || 'cli',
          attachments,
          created_at: typeof parsed.created_at === 'number' ? parsed.created_at : Date.now(),
        });
      }
    } catch {
      try {
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
  return items;
}

export function showWindowsAlert(title, message) {
  if (process.platform !== 'win32') return;
  try {
    const vbsPath = path.join(os.tmpdir(), `wx-bridge-alert-${process.pid}.vbs`);
    const safeTitle = String(title).replace(/"/g, '""');
    const safeMsg = String(message)
      .replace(/"/g, '""')
      .replace(/\r?\n/g, '" & vbCrLf & "');
    const script = `MsgBox "${safeMsg}", 48, "${safeTitle}"\r\n`;
    fs.writeFileSync(
      vbsPath,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(script, 'utf16le')])
    );
    const child = spawn('wscript.exe', ['//nologo', vbsPath], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {
    // Never throw on desktop alert
  }
}

export function writeSessionExpiredNotice(reason) {
  ensureDataDirs();
  const content = [
    `时间: ${new Date().toISOString()}`,
    `原因: ${reason}`,
    '',
    '微信 ClawBot 会话已过期（ret=-14 或 errcode=-14），桥接服务已自动停止轮询并清理旧游标。',
    '请双击项目目录下的 login.cmd（或运行 node src/index.js --login）重新扫码登录。',
    '',
  ].join('\r\n');
  fs.writeFileSync(EXPIRED_NOTICE_FILE, content, 'utf8');
}

export function clearSessionExpiredNotice() {
  if (fs.existsSync(EXPIRED_NOTICE_FILE)) {
    fs.unlinkSync(EXPIRED_NOTICE_FILE);
  }
}

export function pruneOldMedia(maxAgeDays = 7) {
  if (!fs.existsSync(MEDIA_DIR)) return;
  const cutoff = Date.now() - maxAgeDays * 86400 * 1000;
  for (const name of fs.readdirSync(MEDIA_DIR)) {
    const full = path.join(MEDIA_DIR, name);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        fs.unlinkSync(full);
      }
    } catch {
      // Ignore individual file errors
    }
  }
}

function redactSecrets(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('***');
    }
  }
  out = out.replace(/bak_[A-Za-z0-9_-]{8,}/g, 'bak_***');
  return out;
}

export function createLogger(secrets = []) {
  ensureDataDirs();
  const secretList = [...secrets];

  function rotateIfNeeded() {
    try {
      if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) {
        if (fs.existsSync(LOG_BACKUP_FILE)) fs.unlinkSync(LOG_BACKUP_FILE);
        fs.renameSync(LOG_FILE, LOG_BACKUP_FILE);
      }
    } catch {
      // Ignore rotation errors
    }
  }

  function write(level, msg) {
    const line = `[${new Date().toISOString()}] [${level}] ${redactSecrets(msg, secretList)}`;
    if (level === 'ERROR') {
      console.error(line);
    } else {
      console.log(line);
    }
    try {
      rotateIfNeeded();
      fs.appendFileSync(LOG_FILE, `${line}\n`, 'utf8');
    } catch {
      // Ignore file log errors
    }
  }

  return {
    addSecret(s) {
      if (s && !secretList.includes(s)) secretList.push(s);
    },
    info: (msg) => write('INFO', msg),
    warn: (msg) => write('WARN', msg),
    error: (msg) => write('ERROR', msg),
  };
}
