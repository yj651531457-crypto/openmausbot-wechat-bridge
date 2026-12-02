function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Call local OpenMausBot Boss Bot API and handle 200, 202 (working / needs_approval),
 * 409 (thread busy), 404 (stale thread), and transient 5xx/network errors.
 */
export async function callBoss({ config, message, threadId, onNeedsApproval, logger }) {
  const endpoint = `${config.ombBaseUrl}/hooks/api/bots/${encodeURIComponent(config.ombBotId)}/messages`;
  const headers = {
    Authorization: `Bearer ${config.ombBotApiKey}`,
    'Content-Type': 'application/json',
  };

  let currentThreadId = threadId || undefined;
  let clearedStaleThread = false;
  let notifiedApproval = false;

  async function pollThreadUntilDone(tid) {
    const start = Date.now();
    while (Date.now() - start < config.ombMaxWaitMs) {
      await sleep(config.ombPollIntervalMs);
      const res = await fetch(`${endpoint}?thread=${encodeURIComponent(tid)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${config.ombBotApiKey}` },
        signal: AbortSignal.timeout(15000),
      });

      const data = await res.json().catch(() => ({}));
      if (res.status === 200 && typeof data.reply === 'string') {
        return { reply: data.reply, thread: data.thread || tid };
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
          wait: config.ombWaitSeconds,
          ...(currentThreadId ? { thread: currentThreadId } : {}),
        }),
        signal: AbortSignal.timeout((config.ombWaitSeconds + 15) * 1000),
      });

      const data = await res.json().catch(() => ({}));

      if (res.status === 200) {
        return {
          reply: data.reply || '',
          thread: data.thread || currentThreadId || '',
        };
      }

      if (res.status === 202 && data.thread) {
        if (data.status === 'needs_approval' && !notifiedApproval) {
          notifiedApproval = true;
          if (onNeedsApproval) {
            await onNeedsApproval();
          }
        }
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
        await pollThreadUntilDone(currentThreadId);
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
