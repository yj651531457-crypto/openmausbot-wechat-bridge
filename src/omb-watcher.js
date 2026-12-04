import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { cleanMarkdownForWeChat } from './format.js';

const BOSS_FORWARD_KINDS = new Set(['mention', 'brief', 'incident', 'notice', 'routine-failed']);
const OTHER_BOT_FORWARD_KINDS = new Set(['incident', 'routine-failed']);

function toSet(values) {
  if (values instanceof Set) return values;
  if (Array.isArray(values)) return new Set(values.filter(Boolean));
  return new Set();
}

export function shouldForwardNotification(
  row,
  bossBotId,
  wechatThreadIds = new Set(),
  extraForwardBotIds = new Set()
) {
  if (!row) return false;
  const threadSet = toSet(wechatThreadIds);
  const extraSet = toSet(extraForwardBotIds);
  if (row.bot_id === bossBotId) {
    if (BOSS_FORWARD_KINDS.has(row.kind)) return true;
    if (
      (row.kind === 'done' || row.kind === 'question') &&
      row.thread_id &&
      threadSet.has(row.thread_id)
    ) {
      return true;
    }
    return false;
  }
  if (extraSet.has(row.bot_id)) {
    return BOSS_FORWARD_KINDS.has(row.kind);
  }
  return OTHER_BOT_FORWARD_KINDS.has(row.kind);
}

const SILENT_ONLY_RE = /^(?:\[SILENT\]|<SILENT>|HEARTBEAT_OK)\s*$/i;
const SILENT_PREFIX_RE = /^(?:\[SILENT\]|<SILENT>|HEARTBEAT_OK\b)\s*/i;

export function formatNotificationForWeChat(
  row,
  fullText,
  bossBotId,
  extraForwardBotIds = new Set()
) {
  const rawBody = typeof row.body === 'string' ? row.body.trim() : '';
  const hydrated = typeof fullText === 'string' ? fullText.trim() : '';
  const rawText = hydrated.length > rawBody.length ? hydrated : rawBody || row.title || '';
  const text = rawText.replace(SILENT_PREFIX_RE, '').trim();
  const extraSet = toSet(extraForwardBotIds);

  if (row.kind === 'incident' || row.kind === 'routine-failed') {
    const botLabel = row.bot_name || '机器人';
    return `【${botLabel} 故障告警】\n${text}`;
  }
  if (row.bot_id === bossBotId || extraSet.has(row.bot_id)) {
    const botLabel = row.bot_name || 'Boss';
    if (row.kind === 'brief') {
      return `【${botLabel} 简报】\n${text}`;
    }
    if (row.kind === 'notice') {
      return `【${botLabel} 提醒】\n${text}`;
    }
  }
  return text;
}

export function isMatchingSyncDelivery(row, fullText, recentSyncDeliveries = []) {
  if (!row || row.kind !== 'done' || !Array.isArray(recentSyncDeliveries)) return false;
  const normalizedNotif = cleanMarkdownForWeChat(fullText || row.body || '')
    .replace(/\s+/g, '')
    .slice(0, 60);
  for (const d of recentSyncDeliveries) {
    if (!d || d.threadId !== row.thread_id) continue;
    if (typeof row.at === 'number' && Math.abs(row.at - d.deliveredAt) <= 15000) {
      return true;
    }
    if (
      normalizedNotif &&
      d.snippet &&
      (d.snippet.startsWith(normalizedNotif.slice(0, 20)) ||
        normalizedNotif.startsWith(d.snippet.slice(0, 20)))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Poll OpenMausBot's local messages.db (read-only) for new proactive notifications
 * and asynchronous follow-up replies on WeChat threads.
 */
export function pollOpenMausBotNotifications({
  dbPath,
  bossBotId,
  extraForwardBotIds = [],
  lastNotifAt,
  seenIds = [],
  wechatThreadIds = new Set(),
  isSyncTurnActive = false,
  recentSyncDeliveries = [],
  logger,
}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { items: [], lastNotifAt };
  }

  // First startup: anchor at current time so historical notifications are not replayed
  if (!lastNotifAt || lastNotifAt <= 0) {
    return { items: [], lastNotifAt: Date.now() };
  }

  const threadSet = toSet(wechatThreadIds);
  const extraSet = toSet(extraForwardBotIds);
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, at, kind, bot_id, bot_name, thread_id, title, body
         FROM notification_log
         WHERE at > ?
         ORDER BY at ASC
         LIMIT 30`
      )
      .all(lastNotifAt);

    if (!rows.length) {
      return { items: [], lastNotifAt };
    }

    const seenSet = new Set(seenIds);
    const items = [];
    let maxAt = lastNotifAt;
    let holdCursor = false;

    const msgStmt = db.prepare(
      `SELECT text FROM messages
       WHERE thread_id = ? AND role = 'bot' AND kind = 'text' AND at BETWEEN ? AND ?
       ORDER BY abs(at - ?) ASC
       LIMIT 1`
    );

    for (const row of rows) {
      if (isSyncTurnActive && row.kind === 'done' && threadSet.has(row.thread_id)) {
        // Hold cursor before this row so we don't miss it or race with in-flight sync reply
        holdCursor = true;
        continue;
      }

      if (!holdCursor && typeof row.at === 'number' && row.at > maxAt) {
        maxAt = row.at;
      }

      if (!row.id || seenSet.has(row.id)) continue;
      if (!shouldForwardNotification(row, bossBotId, threadSet, extraSet)) continue;

      let fullText = '';
      if (row.thread_id && typeof row.at === 'number') {
        const msgRow = msgStmt.get(row.thread_id, row.at - 5000, row.at + 5000, row.at);
        if (msgRow && typeof msgRow.text === 'string') {
          fullText = msgRow.text;
        }
      }

      if (SILENT_ONLY_RE.test((fullText || row.body || '').trim())) {
        continue;
      }

      if (isMatchingSyncDelivery(row, fullText, recentSyncDeliveries)) {
        continue;
      }

      const text = formatNotificationForWeChat(row, fullText, bossBotId, extraSet);
      if (text) {
        items.push({
          id: row.id,
          at: row.at,
          threadId: row.thread_id || '',
          text,
          source: `omb:${row.kind}`,
        });
      }
    }

    return { items, lastNotifAt: maxAt };
  } catch (err) {
    logger?.warn?.(`OpenMausBot db poll skipped: ${err.message}`);
    return { items: [], lastNotifAt };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error
    }
  }
}

/**
 * Read newly inserted bot text segments for an active thread from OpenMausBot's
 * messages.db (read-only), enabling real-time intermediate message streaming.
 */
export function readTurnBotMessages({
  dbPath,
  threadId,
  afterUserAt = 0,
  minUserAt = 0,
  seenMsgIds = new Set(),
  logger,
}) {
  if (!dbPath || !threadId || !fs.existsSync(dbPath)) {
    return { anchorAt: afterUserAt, newMessages: [] };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    let anchorAt = afterUserAt;
    if (!anchorAt || anchorAt <= 0) {
      const userRow = db
        .prepare(
          `SELECT at FROM messages
           WHERE thread_id = ? AND role = 'user' AND kind = 'text' AND at >= ?
           ORDER BY at DESC
           LIMIT 1`
        )
        .get(threadId, minUserAt || 0);
      if (!userRow || typeof userRow.at !== 'number') {
        return { anchorAt: 0, newMessages: [] };
      }
      anchorAt = userRow.at;
    }

    const rows = db
      .prepare(
        `SELECT id, at, text FROM messages
         WHERE thread_id = ? AND role = 'bot' AND kind = 'text'
           AND at >= ? AND text IS NOT NULL AND trim(text) != ''
         ORDER BY at ASC`
      )
      .all(threadId, anchorAt);

    const newMessages = rows.filter((r) => r && r.id && !seenMsgIds.has(r.id));
    return { anchorAt, newMessages };
  } catch (err) {
    logger?.warn?.(`Turn stream DB poll skipped: ${err.message}`);
    return { anchorAt: afterUserAt, newMessages: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error
    }
  }
}
