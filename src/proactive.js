import fs from 'node:fs';
import path from 'node:path';

export function getZonedParts(now = Date.now(), timeZone = 'Asia/Shanghai') {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const map = {};
  for (const part of fmt.formatToParts(new Date(now))) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const day = `${map.year}-${map.month}-${map.day}`;
  return {
    day,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    hhmm: `${hh}:${mm}`,
    label: `${day} ${hh}:${mm}`,
  };
}

export function parseHHMM(hhmm) {
  const m = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return 0;
  const h = Math.min(23, Math.max(0, Number(m[1])));
  const min = Math.min(59, Math.max(0, Number(m[2])));
  return h * 60 + min;
}

export function isInQuietHours(now, startHHMM, endHHMM, timeZone = 'Asia/Shanghai') {
  const { minutesOfDay } = getZonedParts(now, timeZone);
  const start = parseHHMM(startHHMM);
  const end = parseHHMM(endHHMM);
  if (start === end) return false;
  if (start < end) {
    return minutesOfDay >= start && minutesOfDay < end;
  }
  return minutesOfDay >= start || minutesOfDay < end;
}

export function pickNextCheckinAt(now, minMin = 30, maxMin = 90) {
  const lo = Math.max(1, Number(minMin) || 30);
  const hi = Math.max(lo, Number(maxMin) || 90);
  const offsetMin = lo + Math.random() * (hi - lo);
  return now + Math.round(offsetMin * 60 * 1000);
}

export function hasActiveProactiveTasks(workspaceDir) {
  if (!workspaceDir) return false;
  const boardPath = path.join(workspaceDir, 'PROACTIVE.md');
  if (!fs.existsSync(boardPath)) return false;
  try {
    const content = fs.readFileSync(boardPath, 'utf8');
    const secMatch = content.match(/##\s*正在跟进的事项([\s\S]*?)(?:\n##\s|$)/);
    if (!secMatch) return false;
    const lines = secMatch[1].split(/\r?\n/).map((l) => l.trim());
    return lines.some(
      (l) => /^[-*•]\s+\S/.test(l) && !/^[-*•]\s+[（(]/.test(l)
    );
  } catch {
    return false;
  }
}

export function collectContextFeeds(workspaceDir, maxChars = 6000, maxPerFileChars = 2500) {
  if (!workspaceDir) return '';
  const feedsDir = path.join(workspaceDir, 'context-feeds');
  if (!fs.existsSync(feedsDir)) return '';

  try {
    const entries = fs
      .readdirSync(feedsDir, { withFileTypes: true })
      .filter(
        (d) =>
          d.isFile() &&
          d.name.toLowerCase() !== 'readme.md' &&
          /\.(md|txt|jsonl)$/i.test(d.name)
      )
      .map((d) => {
        const full = path.join(feedsDir, d.name);
        const stat = fs.statSync(full);
        return { name: d.name, full, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 5);

    const blocks = [];
    let total = 0;
    for (const item of entries) {
      const raw = fs.readFileSync(item.full, 'utf8').trim();
      if (!raw) continue;
      const snippet =
        raw.length > maxPerFileChars ? `${raw.slice(0, maxPerFileChars)}\n...` : raw;
      const block = `### ${item.name}\n${snippet}`;
      if (total + block.length > maxChars) break;
      blocks.push(block);
      total += block.length;
    }
    return blocks.join('\n\n');
  } catch {
    return '';
  }
}

export function evaluateProactiveGate({
  config,
  state,
  now = Date.now(),
  force = false,
  hasPendingBoardTasks = false,
}) {
  const p = state.proactive;
  const parts = getZonedParts(now, config.proactiveTimezone);

  if (p.today_day !== parts.day) {
    p.today_day = parts.day;
    p.today_sent_count = 0;
  }

  if (force) {
    return { shouldWake: true, mode: 'manual', canMessageUser: true, reason: 'manual', parts };
  }

  if (!config.proactiveEnabled || !p.enabled) {
    return { shouldWake: false, mode: '', canMessageUser: false, reason: 'disabled', parts };
  }

  if (
    isInQuietHours(now, config.proactiveQuietStart, config.proactiveQuietEnd, config.proactiveTimezone)
  ) {
    return { shouldWake: false, mode: '', canMessageUser: false, reason: 'quiet_hours', parts };
  }

  if (
    p.last_user_msg_at > 0 &&
    now - p.last_user_msg_at < config.proactiveActiveCooldownMin * 60 * 1000
  ) {
    return { shouldWake: false, mode: '', canMessageUser: false, reason: 'recent_chat', parts };
  }

  let canMessageUser = true;
  if (config.proactiveDailyLimit > 0 && p.today_sent_count >= config.proactiveDailyLimit) {
    canMessageUser = false;
  }
  if (p.unreplied_count >= config.proactiveMaxUnreplied) {
    canMessageUser = false;
  } else if (
    p.unreplied_count > 0 &&
    p.last_proactive_sent_at > 0 &&
    now - p.last_proactive_sent_at < config.proactiveUnrepliedGapMin * 60 * 1000
  ) {
    canMessageUser = false;
  }

  const briefMin = parseHHMM(config.proactiveBriefTime);
  let mode = '';
  if (parts.minutesOfDay >= briefMin && p.last_brief_day !== parts.day) {
    mode = 'morning_brief';
  } else if (p.next_checkin_at > 0 && now >= p.next_checkin_at) {
    mode = 'periodic_checkin';
  } else {
    return { shouldWake: false, mode: '', canMessageUser, reason: 'not_due', parts };
  }

  if (!canMessageUser && !hasPendingBoardTasks) {
    return {
      shouldWake: false,
      mode,
      canMessageUser: false,
      reason: 'muted_no_board_tasks',
      parts,
    };
  }

  return { shouldWake: true, mode, canMessageUser, reason: mode, parts };
}

export function buildProactivePrompt({
  mode,
  canMessageUser,
  timeLabel,
  lastUserMsgAt,
  unrepliedCount,
  workspaceDir,
  feedsText,
}) {
  const sinceLastChat =
    lastUserMsgAt > 0
      ? `${Math.max(0, Math.round((Date.now() - lastUserMsgAt) / 60000))} 分钟前`
      : '暂无记录';

  const lines = [
    '[PROACTIVE_WAKEUP]',
    `唤醒模式: ${mode}`,
    `当前时间: ${timeLabel}`,
    `距上次微信互动: ${sinceLastChat}`,
    `当前连续未回复主动消息数: ${unrepliedCount}`,
    `允许主动发微信 (CAN_MESSAGE_USER): ${canMessageUser ? 'true' : 'false'}`,
    `你的工作区路径: ${workspaceDir}`,
    '',
    '请按你的 `proactive-duet` 技能与 `SOUL.md` 执行本次自主唤醒：',
    '1. 读取工作区中的 `STATE.md` 和 `PROACTIVE.md`；如有需要，可调用 OpenMausBot 原生工具（如 `list_bots`、`trigger_info`、`session_search`）了解最新动态。',
    '2. 先独立完成安全准备工作（查资料、整理待办、起草回复或方案、跟进下级异常）并更新 `PROACTIVE.md` 与 `STATE.md`。不可逆或对外高危操作必须先征求确认。',
    '3. 决定是否主动给对方发微信（二选一，严禁混写）：',
    '   - 不发微信（`CAN_MESSAGE_USER` 为 false，或无值得说的新进展/自然话题）：**严格只输出** `[SILENT]`，不要附带任何解释或正文。',
    '   - 要发微信（`CAN_MESSAGE_USER` 为 true 且决定开口）：**直接输出**要发到微信的自然聊天内容（短段落、空行分段、禁止报告腔与模板开场白，不要追问为什么没回），**绝对不要**在开头或任何位置加 `[SILENT]`，也**不要**重复调用 `push.js` 或 `message_person`。',
  ];

  if (feedsText) {
    lines.push('', '[外部情境投喂 context-feeds]', feedsText, '[/外部情境投喂]');
  }

  return lines.join('\n');
}

const SILENT_ONLY_RE = /^(?:\[SILENT\]|<SILENT>|HEARTBEAT_OK)\s*$/i;
const SILENT_PREFIX_RE = /^(?:\[SILENT\]|<SILENT>|HEARTBEAT_OK\b)\s*/i;

export function parseProactiveReply(rawReply, { canMessageUser = true } = {}) {
  const trimmed = typeof rawReply === 'string' ? rawReply.trim() : '';
  if (!trimmed || SILENT_ONLY_RE.test(trimmed)) {
    return { silent: true, text: '' };
  }
  if (!canMessageUser) {
    return { silent: true, text: '' };
  }
  if (SILENT_PREFIX_RE.test(trimmed)) {
    const stripped = trimmed.replace(SILENT_PREFIX_RE, '').trim();
    if (!stripped) return { silent: true, text: '' };
    return { silent: false, text: stripped };
  }
  return { silent: false, text: trimmed };
}
