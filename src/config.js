import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
export const OUTBOX_DIR = path.join(DATA_DIR, 'outbox');

/**
 * Parse a .env file into process.env without overriding already-set variables.
 */
export function loadDotEnv(envPath = path.join(PROJECT_ROOT, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

/**
 * Validate that the OpenMausBot URL strictly points to loopback (127.0.0.1 / localhost).
 */
export function assertLoopbackUrl(rawUrl) {
  const url = new URL(rawUrl);
  const host = url.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(`Refusing non-loopback OMB_BASE_URL host: ${host}`);
  }
  if (url.protocol !== 'http:') {
    throw new Error(`OMB_BASE_URL must use http:// on loopback, got ${url.protocol}`);
  }
  return url.toString().replace(/\/+$/, '');
}

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function loadConfig() {
  loadDotEnv();
  const ombBaseUrl = assertLoopbackUrl(process.env.OMB_BASE_URL || 'http://127.0.0.1:8800');
  const ombBotId = (process.env.OMB_BOT_ID || '').trim();
  const ombBotName = (process.env.OMB_BOT_NAME || 'WeChatBot').trim() || 'WeChatBot';
  const ombBotApiKey = (process.env.OMB_BOT_API_KEY || '').trim();
  const ombExtraForwardBotIds = Array.from(
    new Set(
      String(process.env.OMB_EXTRA_FORWARD_BOT_IDS || '')
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id && id !== ombBotId)
    )
  );

  if (!ombBotId) throw new Error('OMB_BOT_ID is required in .env');
  if (!ombBotApiKey || ombBotApiKey === 'your_omb_bot_api_key_here') {
    throw new Error('OMB_BOT_API_KEY is missing or placeholder in .env');
  }

  const proactiveMinIntervalMin = Math.max(5, intEnv('PROACTIVE_MIN_INTERVAL_MIN', 30));
  const proactiveMaxIntervalMin = Math.max(
    proactiveMinIntervalMin,
    intEnv('PROACTIVE_MAX_INTERVAL_MIN', 90)
  );

  return {
    projectRoot: PROJECT_ROOT,
    dataDir: DATA_DIR,
    mediaDir: MEDIA_DIR,
    outboxDir: OUTBOX_DIR,
    ombBaseUrl,
    ombBotId,
    ombBotName,
    ombBotApiKey,
    ombExtraForwardBotIds,
    ombWaitSeconds: Math.min(300, intEnv('OMB_WAIT_SECONDS', 50)),
    ombPollIntervalMs: Math.max(500, intEnv('OMB_POLL_INTERVAL_MS', 2000)),
    ombStreamPollMs: Math.max(400, intEnv('OMB_STREAM_POLL_MS', 1000)),
    ombMaxWaitMs: Math.max(10000, intEnv('OMB_MAX_WAIT_MS', 600000)),
    ombMessagesDbPath:
      (process.env.OMB_MESSAGES_DB_PATH || '').trim() ||
      path.join(os.homedir(), '.openmausbot', 'messages.db'),
    ombWorkspaceDir:
      (process.env.OMB_WORKSPACE_DIR || '').trim() ||
      path.join(os.homedir(), '.openmausbot', 'workspaces', ombBotId),
    ombWatchIntervalMs: Math.max(1000, intEnv('OMB_WATCH_INTERVAL_MS', 5000)),
    outboxPollIntervalMs: Math.max(500, intEnv('OUTBOX_POLL_INTERVAL_MS', 1000)),
    debounceMs: Math.max(0, intEnv('DEBOUNCE_MS', 1500)),
    bubbleDelayMinMs: intEnv('BUBBLE_DELAY_MIN_MS', 300),
    bubbleDelayMaxMs: Math.max(intEnv('BUBBLE_DELAY_MIN_MS', 300), intEnv('BUBBLE_DELAY_MAX_MS', 500)),
    maxBubblesPerReply: Math.max(1, intEnv('MAX_BUBBLES_PER_REPLY', 6)),
    ilinkTokenMaxSends: Math.max(1, intEnv('ILINK_TOKEN_MAX_SENDS', 10)),
    ilinkKeepaliveHours: Math.max(1, intEnv('ILINK_KEEPALIVE_HOURS', 12)),
    ilinkTokenRenewalNudgeHours: intEnv('ILINK_TOKEN_RENEWAL_NUDGE_HOURS', 20),
    slowNoticeFirstMs: intEnv('SLOW_NOTICE_1_MS', 45000),
    slowNoticeSecondMs: intEnv('SLOW_NOTICE_2_MS', 120000),
    proactiveEnabled: process.env.PROACTIVE_ENABLED !== 'false',
    proactiveTimezone: (process.env.PROACTIVE_TIMEZONE || 'Asia/Shanghai').trim(),
    proactiveQuietStart: (process.env.PROACTIVE_QUIET_START || '01:00').trim(),
    proactiveQuietEnd: (process.env.PROACTIVE_QUIET_END || '09:30').trim(),
    proactiveBriefTime: (process.env.PROACTIVE_BRIEF_TIME || '10:30').trim(),
    proactiveMinIntervalMin,
    proactiveMaxIntervalMin,
    proactiveDailyLimit: intEnv('PROACTIVE_DAILY_LIMIT', 0),
    proactiveActiveCooldownMin: intEnv('PROACTIVE_ACTIVE_COOLDOWN_MIN', 15),
    proactiveMaxUnreplied: Math.max(1, intEnv('PROACTIVE_MAX_UNREPLIED', 2)),
    proactiveUnrepliedGapMin: intEnv('PROACTIVE_UNREPLIED_GAP_MIN', 120),
    ilinkBaseUrl: (process.env.ILINK_BASE_URL || 'https://ilinkai.weixin.qq.com').replace(/\/+$/, ''),
    ilinkPollTimeoutMs: Math.max(5000, intEnv('ILINK_POLL_TIMEOUT_MS', 35000)),
    ilinkChannelVersion: (process.env.ILINK_CHANNEL_VERSION || '1.0.0').trim(),
  };
}
