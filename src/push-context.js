function formatTimeHHMM(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Prepend recent unacknowledged proactive pushes to the user's next WeChat reply
 * so Boss has immediate context of what the user is replying to.
 */
export function prependPushContext(
  userMessage,
  unacknowledgedPushes = [],
  now = Date.now(),
  maxAgeMs = 2 * 3600 * 1000
) {
  if (!Array.isArray(unacknowledgedPushes) || unacknowledgedPushes.length === 0) {
    return userMessage;
  }

  const recent = unacknowledgedPushes.filter(
    (p) => p && typeof p.text === 'string' && p.text.trim() && now - (p.sent_at || 0) <= maxAgeMs
  );
  if (recent.length === 0) {
    return userMessage;
  }

  const lines = recent.map((p) => {
    const snippet = p.text.trim().slice(0, 500);
    return `[${formatTimeHHMM(p.sent_at || now)}] ${snippet}`;
  });

  return [
    '[微信桥接补充上下文：以下是你最近主动推送给用户的微信消息，用户正在回复这些内容]',
    ...lines,
    '[/微信桥接补充上下文]',
    '',
    userMessage,
  ].join('\n');
}
