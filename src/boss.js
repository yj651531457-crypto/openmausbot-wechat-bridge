import fs from 'node:fs';
import { readTurnBotMessages } from './omb-watcher.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Call local OpenMausBot Boss Bot API and handle 200, 202 (working / needs_approval),
 * 409 (thread busy), 404 (stale thread), and transient 5xx/network errors.
 * When `onStreamMessage` is provided and `messages.db` is available, uses `wait: 0`
 * and streams each intermediate bot text segment in real time (~1s latency).
 */
export async function callBoss({
  config,
  message,
  threadId,
  onNeedsApproval,
  onStreamMessage,
  logger,
}) {
  const endpoint = `${config.ombBaseUrl}/hooks/api/bots/${encodeURIComponent(config.ombBotId)}/messages`;
  const headers = {
    Authorization: `Bearer ${config.ombBotApiKey}`,
    'Content-Type': 'application/json',
  };

  const canStream =
    typeof onStreamMessage === 'function' &&
    Boolean(config.ombMessagesDbPath) &&
    fs.existsSync(config.ombMessagesDbPath);
  const waitSeconds = canStream ? 0 : config.ombWaitSeconds;
  const pollIntervalMs = canStream
    ? config.ombStreamPollMs || 1000
    : config.ombPollIntervalMs;

  let currentThreadId = threadId || undefined;
  let clearedStaleThread = false;
  let notifiedApproval = false;

  const seenMsgIds = new Set();
  let anchorAt = 0;
  let turnStartedAt = Date.now() - 2000;
  let streamedCount = 0;
  const streamedTexts = [];

  async function sweepNewMessages(tid) {
    if (!canStream || !tid) return;
    const { anchorAt: nextAnchor, newMessages } = readTurnBotMessages({
      dbPath: config.ombMessagesDbPath,
      threadId: tid,
      afterUserAt: anchorAt,
      minUserAt: turnStartedAt,
      seenMsgIds,
      logger,
    });
    if (nextAnchor > anchorAt) {
      anchorAt = nextAnchor;
    }
    for (const msg of newMessages) {
      seenMsgIds.add(msg.id);
      streamedCount += 1;
      streamedTexts.push(msg.text);
      await onStreamMessage(msg.text, msg.id);
    }
  }

  async function pollThreadUntilDone(tid, { stream = true } = {}) {
    const start = Date.now();
    while (Date.now() - start < config.ombMaxWaitMs) {
      await sleep(pollIntervalMs);
      if (stream) {
        await sweepNewMessages(tid);
      }

      const res = await fetch(`${endpoint}?thread=${encodeURIComponent(tid)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${config.ombBotApiKey}` },
        signal: AbortSignal.timeout(15000),
      });

      const data = await res.json().catch(() => ({}));
      if (res.status === 200 && typeof data.reply === 'string') {
        if (stream) {
          await sweepNewMessages(tid);
        }
        return {
          reply: data.reply,
          thread: data.thread || tid,
          streamedCount,
          streamedTexts,
        };
      }

      if (res.status === 202) {
        if (data.status === 'needs_approval' && !notifiedApproval) {
          notifiedApproval = true;
          if (onNeedsApproval) {
            await onNeedsApproval();
          }
        }
        continue;
      }

      if (res.status === 404) {
        return null;
      }

      if (res.status >= 500) {
        logger.warn(`Boss GET poll HTTP ${res.status}, continuing...`);
        continue;
      }

      throw new Error(`Boss GET poll failed HTTP ${res.status}: ${data.error || JSON.stringify(data)}`);
    }
    throw new Error('等待 Boss 回复超时，请稍后再试或发 /new 开启新对话。');
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message,
          wait: waitSeconds,
          ...(currentThreadId ? { thread: currentThreadId } : {}),
        }),
        signal: AbortSignal.timeout((waitSeconds + 15) * 1000),
      });

      const data = await res.json().catch(() => ({}));

      if (res.status === 200) {
        const tid = data.thread || currentThreadId || '';
        await sweepNewMessages(tid);
        return {
          reply: data.reply || '',
          thread: tid,
          streamedCount,
          streamedTexts,
        };
      }

      if (res.status === 202 && data.thread) {
        if (data.status === 'needs_approval' && !notifiedApproval) {
          notifiedApproval = true;
          if (onNeedsApproval) {
            await onNeedsApproval();
          }
        }
        await sweepNewMessages(data.thread);
        const polled = await pollThreadUntilDone(data.thread);
        if (polled) return polled;
        throw new Error('Boss 会话在轮询期间失效');
      }

      if (res.status === 404 && currentThreadId && !clearedStaleThread) {
        logger.warn(`Boss thread ${currentThreadId} not found (404), starting a fresh thread`);
        currentThreadId = undefined;
        clearedStaleThread = true;
        continue;
      }

      if (res.status === 409 && currentThreadId) {
        logger.warn('Boss thread busy (409), waiting for active turn to finish...');
        await pollThreadUntilDone(currentThreadId, { stream: false });
        anchorAt = 0;
        seenMsgIds.clear();
        streamedCount = 0;
        streamedTexts.length = 0;
        turnStartedAt = Date.now() - 2000;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const delayMs = Math.min(10000, 1000 * 2 ** attempt);
        logger.warn(`Boss POST HTTP ${res.status}: ${data.error || ''}; retrying in ${delayMs}ms`);
        await sleep(delayMs);
        continue;
      }

      throw new Error(`Boss API error HTTP ${res.status}: ${data.error || JSON.stringify(data)}`);
    } catch (err) {
      if (attempt < 2 && (err.name === 'TimeoutError' || err.name === 'TypeError' || /fetch failed/i.test(err.message))) {
        const delayMs = 1500 * 2 ** attempt;
        logger.warn(`Boss request error (${err.message}), retrying in ${delayMs}ms`);
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }

  throw new Error('调用 Boss 接口多次失败，请检查 OpenMausBot 是否正常运行。');
}
