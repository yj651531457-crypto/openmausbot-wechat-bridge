import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const BOSS_FORWARD_KINDS = new Set(['mention', 'brief', 'incident', 'notice', 'routine-failed']);
const OTHER_BOT_FORWARD_KINDS = new Set(['incident', 'routine-failed']);

export function shouldForwardNotification(row, bossBotId) {
  if (!row || row.kind === 'done') return false;
  if (row.bot_id === bossBotId) {
    return BOSS_FORWARD_KINDS.has(row.kind);
  }
  return OTHER_BOT_FORWARD_KINDS.has(row.kind);
}

export function formatNotificationForWeChat(row, fullText, bossBotId) {
  const rawBody = typeof row.body === 'string' ? row.body.trim() : '';
  const hydrated = typeof fullText === 'string' ? fullText.trim() : '';
  const text = hydrated.length > rawBody.length ? hydrated : rawBody || row.title || '';

  if (row.kind === 'incident' || row.kind === 'routine-failed') {
    const botLabel = row.bot_name || '机器人';
    return `【${botLabel} 故障告警】\n${text}`;
  }
  if (row.bot_id === bossBotId && row.kind === 'brief') {
    return `【Boss 简报】\n${text}`;
  }
  if (row.bot_id === bossBotId && row.kind === 'notice') {
    return `【Boss 提醒】\n${text}`;
  }
  return text;
}

/**
 * Poll OpenMausBot's local messages.db (read-only) for new proactive notifications.
 */
export function pollOpenMausBotNotifications({
  dbPath,
  bossBotId,
  lastNotifAt,
  seenIds = [],
  logger,
}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { items: [], lastNotifAt };
  }

  // First startup: anchor at current time so historical notifications are not replayed
  if (!lastNotifAt || lastNotifAt <= 0) {
    return { items: [], lastNotifAt: Date.now() };
  }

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

    const msgStmt = db.prepare(
      `SELECT text FROM messages
       WHERE thread_id = ? AND role = 'bot' AND kind = 'text' AND at BETWEEN ? AND ?
       ORDER BY abs(at - ?) ASC
       LIMIT 1`
    );

    for (const row of rows) {
      if (typeof row.at === 'number' && row.at > maxAt) {
        maxAt = row.at;
      }
      if (!row.id || seenSet.has(row.id)) continue;
      if (!shouldForwardNotification(row, bossBotId)) continue;

      let fullText = '';
      if (row.thread_id && typeof row.at === 'number') {
        const msgRow = msgStmt.get(row.thread_id, row.at - 3000, row.at + 3000, row.at);
        if (msgRow && typeof msgRow.text === 'string') {
          fullText = msgRow.text;
        }
      }

      const text = formatNotificationForWeChat(row, fullText, bossBotId);
      if (text) {
        items.push({
          id: row.id,
          at: row.at,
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
