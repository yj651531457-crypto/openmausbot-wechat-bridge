import path from 'node:path';
import { callBoss } from './boss.js';
import {
  cleanMarkdownForWeChat,
  extractReplyAttachments,
  packBubblesToLimit,
  splitIntoWeChatBubbles,
} from './format.js';
import {
  DeliveryError,
  downloadAndDecryptFile,
  downloadAndDecryptImage,
  getConfig,
  getUpdates,
  sendFileMessage,
  sendImageMessage,
  sendMessage,
  sendTyping,
  SessionExpiredError,
} from './ilink.js';
import { pollOpenMausBotNotifications } from './omb-watcher.js';
import {
  buildProactivePrompt,
  collectContextFeeds,
  evaluateProactiveGate,
  getZonedParts,
  hasActiveProactiveTasks,
  isInQuietHours,
  parseProactiveReply,
  pickNextCheckinAt,
} from './proactive.js';
import { prependPushContext } from './push-context.js';
import {
  drainOutboxFiles,
  loadState,
  pruneOldMedia,
  saveState,
  showWindowsAlert,
  writeSessionExpiredNotice,
} from './storage.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatHHMM(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatUptime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}小时${m}分`;
  if (m > 0) return `${m}分${s}秒`;
  return `${s}秒`;
}

function getMessageId(msg) {
  return msg?.message_id || msg?.msg_id || (msg?.seq !== undefined ? `seq:${msg.seq}` : '');
}

async function extractInboundContent(msg, config, logger) {
  const items = Array.isArray(msg?.item_list) ? msg.item_list : [];
  const parts = [];
  let hasUnsupportedOnly = items.length > 0;
  let hasEmptyVoice = false;

  for (const item of items) {
    if (item?.type === 1 && typeof item?.text_item?.text === 'string') {
      hasUnsupportedOnly = false;
      const text = item.text_item.text.trim();
      if (text) {
        if (item.ref_msg?.title || item.ref_msg?.message_item?.text_item?.text) {
          const refText = item.ref_msg.message_item?.text_item?.text || item.ref_msg.title;
          parts.push(`[引用消息: ${refText}]\n${text}`);
        } else {
          parts.push(text);
        }
      }
    } else if (item?.type === 2 && item?.image_item) {
      hasUnsupportedOnly = false;
      try {
        const imgPath = await downloadAndDecryptImage(item.image_item, config.mediaDir);
        logger.info(`Downloaded & decrypted inbound image to ${imgPath}`);
        parts.push(
          `[用户发送了一张图片，已保存到本地路径: ${imgPath}，请直接读取查看]`
        );
      } catch (err) {
        logger.error(`Failed to download/decrypt WeChat image: ${err.message}`);
        parts.push('[用户发送了一张图片，但下载解密失败]');
      }
    } else if (item?.type === 3 && item?.voice_item) {
      hasUnsupportedOnly = false;
      const asrText = typeof item.voice_item.text === 'string' ? item.voice_item.text.trim() : '';
      if (asrText) {
        logger.info(`Received voice ASR text (${asrText.length} chars)`);
        parts.push(`[语音消息] ${asrText}`);
      } else {
        hasEmptyVoice = true;
      }
    } else if (item?.type === 4 && item?.file_item) {
      hasUnsupportedOnly = false;
      try {
        const { outPath, fileName } = await downloadAndDecryptFile(item.file_item, config.mediaDir);
        logger.info(`Downloaded & decrypted inbound file "${fileName}" to ${outPath}`);
        parts.push(
          `[用户发送了一个文件「${fileName}」，已保存到本地路径: ${outPath}，请直接读取处理]`
        );
      } catch (err) {
        logger.error(`Failed to download/decrypt WeChat file: ${err.message}`);
        parts.push('[用户发送了一个文件，但下载解密失败]');
      }
    }
  }

  return {
    text: parts.join('\n').trim(),
    hasUnsupportedOnly,
    hasEmptyVoice,
  };
}

export async function runBridge(config, creds, logger, { isDaemon = false } = {}) {
  logger.addSecret(creds.bot_token);
  logger.addSecret(config.ombBotApiKey);
  pruneOldMedia(7);

  const startedAt = Date.now();
  let state = loadState();
  let stopped = false;
  let pollTimeoutMs = config.ilinkPollTimeoutMs + 5000;
  let backoffMs = 1000;
  let awaitingFreshToken = false;

  // Coalescing queue state
  let pendingTexts = [];
  let debounceTimer = null;
  let processing = false;

  // Serialize proactive & reply WeChat sends
  let sendChain = Promise.resolve();
  let recentSyncDeliveries = [];
  let outboxTimer = null;
  let ombWatchTimer = null;
  let proactiveTimer = null;
  let outboxBusy = false;
  let ombWatchBusy = false;
  let proactiveBusy = false;
  let keepaliveBusy = false;

  function stopTimers() {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (outboxTimer) clearInterval(outboxTimer);
    if (ombWatchTimer) clearInterval(ombWatchTimer);
    if (proactiveTimer) clearInterval(proactiveTimer);
  }

  const stopSignalHandler = (sig) => {
    logger.info(`Received ${sig}, shutting down bridge...`);
    stopped = true;
    stopTimers();
  };
  process.on('SIGINT', stopSignalHandler);
  process.on('SIGTERM', stopSignalHandler);

  function handleSessionExpiry(err) {
    stopped = true;
    stopTimers();
    state.get_updates_buf = '';
    saveState(state);
    writeSessionExpiredNotice(err.message);
    const loginCmdPath = path.join(config.projectRoot, 'login.cmd');
    showWindowsAlert(
      '微信 Boss 桥接需要重新登录',
      `微信 ClawBot 会话已过期 (ret=-14)，已自动停止轮询。\n\n请双击 ${loginCmdPath} 重新扫码登录。`
    );
    logger.error('===========================================================');
    logger.error('微信 ClawBot 会话已过期 (ret=-14 / errcode=-14)！');
    logger.error('已立即停止轮询并清理同步游标。');
    logger.error('请运行 login.cmd（或 node src/index.js --login）重新扫码登录。');
    logger.error('===========================================================');
    if (!isDaemon) {
      process.exitCode = 1;
    }
  }

  async function paceDelay() {
    const minDelay = config.bubbleDelayMinMs ?? 300;
    const maxDelay = config.bubbleDelayMaxMs ?? 500;
    const delayMs = minDelay + Math.floor(Math.random() * (maxDelay - minDelay + 1));
    if (delayMs > 0) await sleep(delayMs);
  }

  function makeQuotaDeliveryError(message, unsentBubbles, unsentAttachments) {
    return Object.assign(new DeliveryError(message, -2), {
      unsentBubbles,
      unsentAttachments,
    });
  }

  async function sendTrackedText(text) {
    if (!state.context_token) return null;
    if ((state.token_send_count || 0) >= config.ilinkTokenMaxSends) {
      awaitingFreshToken = true;
      throw makeQuotaDeliveryError('Local per-token quota reached', [text], []);
    }
    try {
      const res = await sendMessage(creds, config, creds.ilink_user_id, state.context_token, text);
      state.token_send_count = (state.token_send_count || 0) + 1;
      saveState(state);
      return res;
    } catch (err) {
      if (err instanceof DeliveryError) {
        awaitingFreshToken = true;
      }
      throw err;
    }
  }

  async function deliverReply(
    rawReply,
    extraAttachments = [],
    { prepackedBubbles = null, maxBubblesOverride = null } = {}
  ) {
    const remainingQuota = Math.max(1, config.ilinkTokenMaxSends - (state.token_send_count || 0));
    const { textWithoutTags, attachments: tagAttachments } = extractReplyAttachments(rawReply);
    const allAttachments = [
      ...tagAttachments,
      ...(Array.isArray(extraAttachments) ? extraAttachments : []),
    ];
    const textQuota = Math.max(1, remainingQuota - allAttachments.length);

    let toSend;
    if (Array.isArray(prepackedBubbles) && prepackedBubbles.length > 0) {
      toSend = packBubblesToLimit(
        prepackedBubbles,
        Math.min(maxBubblesOverride || config.maxBubblesPerReply, textQuota),
        1900
      );
    } else {
      const rawBubbles = splitIntoWeChatBubbles(textWithoutTags, 1900);
      const packed = packBubblesToLimit(
        rawBubbles,
        Math.min(maxBubblesOverride || config.maxBubblesPerReply, textQuota),
        1900
      );
      toSend =
        packed.length > 0
          ? packed
          : allAttachments.length > 0
            ? []
            : ['（' + config.ombBotName + ' 已处理，但未返回文本内容）'];
    }

    for (let i = 0; i < toSend.length; i++) {
      if ((state.token_send_count || 0) >= config.ilinkTokenMaxSends) {
        throw makeQuotaDeliveryError(
          'Local per-token quota reached',
          toSend.slice(i),
          allAttachments
        );
      }
      try {
        await sendMessage(creds, config, creds.ilink_user_id, state.context_token, toSend[i]);
        state.token_send_count = (state.token_send_count || 0) + 1;
        saveState(state);
      } catch (err) {
        if (err instanceof DeliveryError) {
          throw makeQuotaDeliveryError(err.message, toSend.slice(i), allAttachments);
        }
        throw err;
      }
      if (i < toSend.length - 1 || allAttachments.length > 0) {
        await paceDelay();
      }
    }

    let sentAttachments = 0;
    for (let i = 0; i < allAttachments.length; i++) {
      const att = allAttachments[i];
      if ((state.token_send_count || 0) >= config.ilinkTokenMaxSends) {
        throw makeQuotaDeliveryError(
          'Local per-token quota reached',
          [],
          allAttachments.slice(i)
        );
      }
      try {
        if (att.kind === 'image') {
          await sendImageMessage(creds, config, creds.ilink_user_id, state.context_token, att.filePath);
        } else {
          await sendFileMessage(creds, config, creds.ilink_user_id, state.context_token, att.filePath);
        }
        state.token_send_count = (state.token_send_count || 0) + 1;
        saveState(state);
        sentAttachments++;
      } catch (err) {
        if (err instanceof SessionExpiredError) {
          throw err;
        }
        if (err instanceof DeliveryError) {
          throw makeQuotaDeliveryError(err.message, [], allAttachments.slice(i));
        }
        logger.warn(`Failed to send attachment ${att.filePath}: ${err.message}`);
        if ((state.token_send_count || 0) < config.ilinkTokenMaxSends) {
          await sendMessage(
            creds,
            config,
            creds.ilink_user_id,
            state.context_token,
            `[附件发送失败（${path.basename(att.filePath)}）：${err.message}]`
          )
            .then(() => {
              state.token_send_count = (state.token_send_count || 0) + 1;
              saveState(state);
            })
            .catch(() => {});
        }
      }
      if (i < allAttachments.length - 1) {
        await paceDelay();
      }
    }

    return { bubbleCount: toSend.length, sentAttachments };
  }

  function queuePendingPush(item) {
    const idx = state.pending_pushes.findIndex((p) => p.id === item.id);
    const record = {
      id: item.id,
      text: item.text || '',
      source: item.source || 'push',
      bubbles: Array.isArray(item.bubbles) ? item.bubbles : undefined,
      attachments: Array.isArray(item.attachments) ? item.attachments : [],
      retries: typeof item.retries === 'number' ? item.retries : 0,
      created_at: item.created_at || Date.now(),
    };
    if (idx !== -1) {
      state.pending_pushes[idx] = record;
    } else {
      state.pending_pushes.push(record);
    }
    if (state.pending_pushes.length > 50) {
      state.pending_pushes = state.pending_pushes.slice(-50);
    }
    saveState(state);
  }

  function recordUnacknowledgedPush(item) {
    if (
      item.source === 'omb:done' &&
      item.threadId &&
      item.threadId === state.boss_thread_id
    ) {
      return;
    }
    const summaryText =
      item.text ||
      (Array.isArray(item.attachments) && item.attachments.length > 0
        ? `[已发送 ${item.attachments.length} 个附件]`
        : '');
    if (!summaryText) return;
    state.unacknowledged_pushes.push({
      id: item.id,
      text: summaryText,
      source: item.source || 'push',
      sent_at: Date.now(),
    });
    if (state.unacknowledged_pushes.length > 5) {
      state.unacknowledged_pushes = state.unacknowledged_pushes.slice(-5);
    }
    saveState(state);
  }

  function enqueueSend(fn) {
    sendChain = sendChain.then(fn, fn);
    return sendChain;
  }

  async function tryDeliverProactivePush(item, { isReplay = false, reservedQuota = 0 } = {}) {
    if (stopped) return false;
    if (isReplay && (item.retries || 0) >= 2) {
      logger.warn(`Dropping pending push after max retries: id=${item.id}`);
      return true;
    }

    const tokenExpiredByAge =
      state.token_updated_at > 0 && Date.now() - state.token_updated_at >= 24 * 3600 * 1000;
    const availableQuota =
      config.ilinkTokenMaxSends - (state.token_send_count || 0) - reservedQuota;
    if (
      !state.context_token ||
      awaitingFreshToken ||
      tokenExpiredByAge ||
      (reservedQuota > 0 && availableQuota <= 0)
    ) {
      queuePendingPush(item);
      logger.info(
        `Proactive push queued (token/quota unavailable): id=${item.id}, sendCount=${state.token_send_count || 0}`
      );
      return false;
    }

    const ageMs = Date.now() - (item.created_at || Date.now());
    const hasPrepacked = Array.isArray(item.bubbles) && item.bubbles.length > 0;
    const prepackedBubbles =
      hasPrepacked && isReplay && ageMs > 5 * 60 * 1000
        ? [`[延迟补发 · ${formatHHMM(item.created_at)}]\n${item.bubbles[0]}`, ...item.bubbles.slice(1)]
        : hasPrepacked
          ? item.bubbles
          : null;
    const textToSend =
      !hasPrepacked && isReplay && ageMs > 5 * 60 * 1000 && item.text
        ? `[延迟补发 · ${formatHHMM(item.created_at)}]\n${item.text}`
        : item.text || '';

    try {
      const { bubbleCount, sentAttachments } = await deliverReply(
        textToSend,
        item.attachments || [],
        {
          prepackedBubbles,
          maxBubblesOverride: availableQuota > 0 ? Math.min(config.maxBubblesPerReply, availableQuota) : null,
        }
      );
      recordUnacknowledgedPush(item);
      logger.info(
        `Delivered proactive push to WeChat (source=${item.source}, bubbles=${bubbleCount}, attachments=${sentAttachments}, id=${item.id})`
      );
      return true;
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        handleSessionExpiry(err);
        return false;
      }
      if (err instanceof DeliveryError) {
        awaitingFreshToken = true;
        const nextRetries = (item.retries || 0) + 1;
        const hasRemaining =
          (Array.isArray(err.unsentBubbles) && err.unsentBubbles.length > 0) ||
          (Array.isArray(err.unsentAttachments) && err.unsentAttachments.length > 0);
        if (hasRemaining && nextRetries < 2) {
          queuePendingPush({
            ...item,
            bubbles: err.unsentBubbles,
            attachments: err.unsentAttachments || [],
            retries: nextRetries,
          });
          logger.warn(
            `Proactive push partial/rejected (${err.message}); queued unsent remainder (remainingBubbles=${err.unsentBubbles?.length || 0}, retry=${nextRetries}).`
          );
        } else {
          logger.warn(`Proactive push dropped after retry limit (${err.message}): id=${item.id}`);
        }
        return false;
      }
      logger.error(`Proactive push delivery error: ${err.message}`);
      return false;
    }
  }

  async function flushPendingPushes({ reservedQuota = 4 } = {}) {
    if (!state.context_token || awaitingFreshToken || state.pending_pushes.length === 0) return;
    const queue = [...state.pending_pushes];
    state.pending_pushes = [];
    saveState(state);

    for (let i = 0; i < queue.length; i++) {
      const ok = await tryDeliverProactivePush(queue[i], { isReplay: true, reservedQuota });
      if (!ok) {
        for (let j = i + 1; j < queue.length; j++) {
          queuePendingPush(queue[j]);
        }
        break;
      }
      if (i < queue.length - 1) await sleep(350);
    }
  }

  async function checkBossReachable() {
    try {
      const res = await fetch(config.ombBaseUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(2000),
      });
      return res.status < 500;
    } catch {
      return false;
    }
  }

  async function processPendingBatch() {
    if (processing || pendingTexts.length === 0 || stopped) return;
    processing = true;

    try {
      while (pendingTexts.length > 0 && !stopped) {
        const batch = pendingTexts.splice(0, pendingTexts.length);
        const rawCombined = batch.join('\n');
        const hadUnack = state.unacknowledged_pushes.length > 0;
        const combinedMessage = prependPushContext(rawCombined, state.unacknowledged_pushes);
        if (hadUnack) {
          state.unacknowledged_pushes = [];
          saveState(state);
        }

        let typingTicket = '';
        let typingTimer = null;
        let slowTimer1 = null;
        let slowTimer2 = null;
        let approvalNotified = false;

        try {
          try {
            const cfg = await getConfig(creds, config, creds.ilink_user_id, state.context_token);
            typingTicket = cfg?.typing_ticket || '';
          } catch (err) {
            if (err instanceof SessionExpiredError) throw err;
            logger.warn(`getconfig failed (typing indicator skipped): ${err.message}`);
          }

          if (typingTicket) {
            await sendTyping(creds, config, creds.ilink_user_id, typingTicket, 1).catch((e) => {
              if (e instanceof SessionExpiredError) throw e;
              logger.warn(`sendtyping(1) failed: ${e.message}`);
            });
            typingTimer = setInterval(() => {
              sendTyping(creds, config, creds.ilink_user_id, typingTicket, 1).catch((e) => {
                logger.warn(`sendtyping keepalive failed: ${e.message}`);
              });
            }, 5000);
          }

          if (config.slowNoticeFirstMs > 0) {
            slowTimer1 = setTimeout(() => {
              if (stopped || approvalNotified) return;
              enqueueSend(() => sendTrackedText('还在处理中，稍等一下哦')).catch((e) =>
                logger.warn(`Slow notice 1 failed: ${e.message}`)
              );
            }, config.slowNoticeFirstMs);
          }

          if (config.slowNoticeSecondMs > 0) {
            slowTimer2 = setTimeout(() => {
              if (stopped) return;
              enqueueSend(() =>
                sendTrackedText('这个任务稍微复杂一点，还在继续处理中，请稍候')
              ).catch((e) => logger.warn(`Slow notice 2 failed: ${e.message}`));
            }, config.slowNoticeSecondMs);
          }

          logger.info(
            `Forwarding message to Boss (chars=${combinedMessage.length}, thread=${state.boss_thread_id || 'new'})`
          );
          let totalBubbles = 0;
          let totalAttachments = 0;
          const result = await callBoss({
            config,
            message: combinedMessage,
            threadId: state.boss_thread_id,
            logger,
            onStreamMessage: async (segmentText) => {
              const r = await enqueueSend(() => deliverReply(segmentText));
              totalBubbles += r.bubbleCount;
              totalAttachments += r.sentAttachments;
            },
            onNeedsApproval: async () => {
              approvalNotified = true;
              logger.info('Boss needs desktop approval, notifying user on WeChat');
              await enqueueSend(() =>
                sendTrackedText(
                  config.ombBotName + ' 需要你在电脑端 OpenMausBot 点击确认授权，确认后会继续回复你。'
                )
              ).catch((e) => logger.warn(`Approval notify failed: ${e.message}`));
            },
          });

          if (result.thread && result.thread !== state.boss_thread_id) {
            state.boss_thread_id = result.thread;
            if (!state.wechat_thread_ids.includes(result.thread)) {
              state.wechat_thread_ids.push(result.thread);
              if (state.wechat_thread_ids.length > 5) {
                state.wechat_thread_ids = state.wechat_thread_ids.slice(-5);
              }
            }
            saveState(state);
          }

          const lastStreamed =
            Array.isArray(result.streamedTexts) && result.streamedTexts.length > 0
              ? result.streamedTexts[result.streamedTexts.length - 1]
              : result.reply;
          recentSyncDeliveries.push({
            threadId: result.thread || state.boss_thread_id,
            deliveredAt: Date.now(),
            snippet: cleanMarkdownForWeChat(lastStreamed || result.reply)
              .replace(/\s+/g, '')
              .slice(0, 60),
          });
          if (recentSyncDeliveries.length > 10) {
            recentSyncDeliveries = recentSyncDeliveries.slice(-10);
          }

          if (!result.streamedCount) {
            const r = await enqueueSend(() => deliverReply(result.reply));
            totalBubbles += r.bubbleCount;
            totalAttachments += r.sentAttachments;
          }
          logger.info(
            `Delivered Boss reply to WeChat (streamed=${result.streamedCount || 0}, bubbles=${totalBubbles}, attachments=${totalAttachments}, thread=${state.boss_thread_id})`
          );
        } catch (err) {
          if (err instanceof SessionExpiredError) {
            throw err;
          }
          if (err instanceof DeliveryError) {
            awaitingFreshToken = true;
            const hasRemaining =
              (Array.isArray(err.unsentBubbles) && err.unsentBubbles.length > 0) ||
              (Array.isArray(err.unsentAttachments) && err.unsentAttachments.length > 0);
            if (hasRemaining) {
              queuePendingPush({
                id: `reply-${Date.now()}`,
                text: '',
                bubbles: err.unsentBubbles || [],
                attachments: err.unsentAttachments || [],
                source: 'reply-remainder',
                retries: 0,
                created_at: Date.now(),
              });
              logger.warn(
                `Reply hit WeChat token quota (${err.message}); queued unsent remainder for next user message.`
              );
            } else {
              logger.error(`Turn delivery failed (${err.message})`);
            }
          } else {
            logger.error(`Turn processing failed: ${err.message}`);
            if (state.context_token && !awaitingFreshToken) {
              await enqueueSend(() =>
                sendTrackedText(`处理消息时遇到问题：${err.message}`)
              ).catch(() => {});
            }
          }
        } finally {
          if (slowTimer1) clearTimeout(slowTimer1);
          if (slowTimer2) clearTimeout(slowTimer2);
          if (typingTimer) clearInterval(typingTimer);
          if (typingTicket) {
            await sendTyping(creds, config, creds.ilink_user_id, typingTicket, 2).catch(() => {});
          }
        }
      }
    } finally {
      processing = false;
    }
  }

  function scheduleFlush() {
    if (processing) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      processPendingBatch().catch((err) => {
        if (err instanceof SessionExpiredError) {
          handleSessionExpiry(err);
        } else {
          logger.error(`Unexpected batch error: ${err.message}`);
        }
      });
    }, config.debounceMs);
  }

  // Initialize OpenMausBot watcher & proactive checkin anchors if first run
  let initChanged = false;
  if (!state.last_notif_at) {
    state.last_notif_at = Date.now();
    initChanged = true;
  }
  if (!state.proactive.next_checkin_at) {
    state.proactive.next_checkin_at = pickNextCheckinAt(
      Date.now(),
      config.proactiveMinIntervalMin,
      config.proactiveMaxIntervalMin
    );
    initChanged = true;
  }
  if (initChanged) {
    saveState(state);
  }

  async function runProactiveTick({ force = false } = {}) {
    if (stopped || proactiveBusy) return;
    if (!force && (processing || pendingTexts.length > 0)) return;
    proactiveBusy = true;

    try {
      const now = Date.now();
      const hasPendingBoardTasks = hasActiveProactiveTasks(config.ombWorkspaceDir);
      const gate = evaluateProactiveGate({
        config,
        state,
        now,
        force,
        hasPendingBoardTasks,
      });

      if (gate.mode === 'periodic_checkin' || (!gate.shouldWake && now >= state.proactive.next_checkin_at)) {
        state.proactive.next_checkin_at = pickNextCheckinAt(
          now,
          config.proactiveMinIntervalMin,
          config.proactiveMaxIntervalMin
        );
        saveState(state);
      }

      if (!gate.shouldWake) {
        return;
      }

      const bossOk = await checkBossReachable();
      if (!bossOk) {
        logger.warn(`Proactive wakeup skipped (${gate.mode}): OpenMausBot 127.0.0.1:8800 unreachable`);
        if (force && state.context_token) {
          await enqueueSend(() =>
            sendTrackedText('OpenMausBot 本地服务暂不可达，请确认电脑端已启动。')
          ).catch(() => {});
        }
        return;
      }

      if (state.proactive.proactive_thread_day !== gate.parts.day) {
        state.proactive.proactive_thread_day = gate.parts.day;
        state.proactive.proactive_thread_id = '';
      }

      const feedsText = collectContextFeeds(config.ombWorkspaceDir);
      const prompt = buildProactivePrompt({
        mode: gate.mode,
        canMessageUser: gate.canMessageUser,
        timeLabel: gate.parts.label,
        lastUserMsgAt: state.proactive.last_user_msg_at,
        unrepliedCount: state.proactive.unreplied_count,
        workspaceDir: config.ombWorkspaceDir,
        feedsText,
      });

      logger.info(
        `Waking Boss for proactive ${gate.mode} (canMessageUser=${gate.canMessageUser})`
      );
      const result = await callBoss({
        config,
        message: prompt,
        threadId: state.proactive.proactive_thread_id,
        logger,
      });

      state.proactive.last_wakeup_at = Date.now();
      if (result.thread) {
        state.proactive.proactive_thread_id = result.thread;
      }
      if (gate.mode === 'morning_brief') {
        state.proactive.last_brief_day = gate.parts.day;
      }
      saveState(state);

      const rawTrimmed = typeof result.reply === 'string' ? result.reply.trim() : '';
      const parsed = parseProactiveReply(result.reply, {
        canMessageUser: gate.canMessageUser,
      });
      if (!parsed.silent && /^(?:\[SILENT\]|<SILENT>|HEARTBEAT_OK\b)/i.test(rawTrimmed)) {
        logger.warn(
          `Stripped leading silent marker from proactive reply (mode=${gate.mode}, chars=${parsed.text.length})`
        );
      }
      if (parsed.silent) {
        logger.info(`Proactive wakeup completed silently (mode=${gate.mode})`);
        if (force && state.context_token) {
          await enqueueSend(() =>
            sendTrackedText('刚刚巡检了一圈，目前一切正常，没有需要特别打扰你的新事项。')
          ).catch(() => {});
        }
        return;
      }

      const delivered = await enqueueSend(() =>
        tryDeliverProactivePush({
          id: `proactive-${Date.now()}`,
          text: parsed.text,
          source: `proactive:${gate.mode}`,
          created_at: Date.now(),
        })
      );

      if (delivered) {
        state.proactive.today_sent_count += 1;
        state.proactive.unreplied_count += 1;
        state.proactive.last_proactive_sent_at = Date.now();
        saveState(state);
      }
    } catch (err) {
      logger.warn(`Proactive tick error: ${err.message}`);
    } finally {
      proactiveBusy = false;
    }
  }

  async function runKeepaliveAndRenewal() {
    if (stopped || keepaliveBusy) return;
    keepaliveBusy = true;
    try {
      const now = Date.now();
      const keepaliveMs = config.ilinkKeepaliveHours * 3600 * 1000;
      if (now - (state.last_keepalive_at || 0) >= keepaliveMs) {
        try {
          await getConfig(creds, config, creds.ilink_user_id, state.context_token || '');
          state.last_keepalive_at = now;
          saveState(state);
          logger.info('12h iLink keepalive health check OK');
        } catch (err) {
          if (err instanceof SessionExpiredError) {
            handleSessionExpiry(err);
            return;
          }
          logger.warn(`12h iLink keepalive check failed: ${err.message}`);
        }
      }

      const nudgeHours = config.ilinkTokenRenewalNudgeHours;
      if (
        nudgeHours > 0 &&
        state.context_token &&
        !awaitingFreshToken &&
        state.token_updated_at > 0 &&
        now - state.token_updated_at >= nudgeHours * 3600 * 1000 &&
        now - state.token_updated_at < 24 * 3600 * 1000 &&
        (state.last_renewal_nudge_at || 0) < state.token_updated_at &&
        (state.token_send_count || 0) < config.ilinkTokenMaxSends &&
        !isInQuietHours(
          now,
          config.proactiveQuietStart,
          config.proactiveQuietEnd,
          config.proactiveTimezone
        )
      ) {
        await enqueueSend(async () => {
          await sendTrackedText(
            '快一天没在微信说话啦，随便回我个字或者表情帮我续一下微信通道哦，不然过会儿我就发不进消息了'
          );
          state.last_renewal_nudge_at = Date.now();
          saveState(state);
          logger.info('Sent 20h context_token renewal nudge to WeChat');
        }).catch((err) => {
          if (err instanceof SessionExpiredError) {
            handleSessionExpiry(err);
          } else {
            logger.warn(`20h renewal nudge failed: ${err.message}`);
          }
        });
      }
    } finally {
      keepaliveBusy = false;
    }
  }

  proactiveTimer = setInterval(() => {
    runKeepaliveAndRenewal().catch((err) => {
      logger.warn(`Keepalive timer error: ${err.message}`);
    });
    runProactiveTick({ force: false }).catch((err) => {
      logger.warn(`Proactive timer error: ${err.message}`);
    });
  }, 60000);

  // Channel B: Outbox CLI watcher
  outboxTimer = setInterval(() => {
    if (stopped || outboxBusy) return;
    outboxBusy = true;
    enqueueSend(async () => {
      const items = drainOutboxFiles(config.outboxDir);
      for (const item of items) {
        await tryDeliverProactivePush(item);
      }
    })
      .catch((err) => logger.warn(`Outbox poll error: ${err.message}`))
      .finally(() => {
        outboxBusy = false;
      });
  }, config.outboxPollIntervalMs);

  // Channel A: OpenMausBot notification_log watcher
  ombWatchTimer = setInterval(() => {
    if (stopped || ombWatchBusy) return;
    ombWatchBusy = true;
    enqueueSend(async () => {
      const wechatThreads = new Set(
        [state.boss_thread_id, ...(state.wechat_thread_ids || [])].filter(Boolean)
      );
      const { items, lastNotifAt } = pollOpenMausBotNotifications({
        dbPath: config.ombMessagesDbPath,
        bossBotId: config.ombBotId,
        extraForwardBotIds: config.ombExtraForwardBotIds,
        lastNotifAt: state.last_notif_at,
        seenIds: state.seen_notif_ids,
        wechatThreadIds: wechatThreads,
        isSyncTurnActive: processing,
        recentSyncDeliveries,
        logger,
      });

      let stateChanged = false;
      if (lastNotifAt && lastNotifAt > state.last_notif_at) {
        state.last_notif_at = lastNotifAt;
        stateChanged = true;
      }
      if (items.length > 0) {
        for (const item of items) {
          if (!state.seen_notif_ids.includes(item.id)) {
            state.seen_notif_ids.push(item.id);
          }
        }
        if (state.seen_notif_ids.length > 200) {
          state.seen_notif_ids = state.seen_notif_ids.slice(-200);
        }
        stateChanged = true;
      }
      if (stateChanged) {
        saveState(state);
      }

      for (const item of items) {
        await tryDeliverProactivePush(item);
      }
    })
      .catch((err) => logger.warn(`OMB watcher error: ${err.message}`))
      .finally(() => {
        ombWatchBusy = false;
      });
  }, config.ombWatchIntervalMs);

  logger.info(
    `WeChat ↔ Boss bridge started (owner=${creds.ilink_user_id}, boss=${config.ombBotId}, extraForward=${config.ombExtraForwardBotIds.join(',') || 'none'}, daemon=${isDaemon})`
  );

  while (!stopped) {
    try {
      const resp = await getUpdates(creds, config, state.get_updates_buf, pollTimeoutMs);
      backoffMs = 1000;

      if (typeof resp?.longpolling_timeout_ms === 'number' && resp.longpolling_timeout_ms > 0) {
        pollTimeoutMs = resp.longpolling_timeout_ms + 5000;
      }

      if (typeof resp?.get_updates_buf === 'string' && resp.get_updates_buf.length > 0) {
        state.get_updates_buf = resp.get_updates_buf;
        saveState(state);
      }

      const msgs = Array.isArray(resp?.msgs) ? resp.msgs : [];
      for (const msg of msgs) {
        if (msg?.from_user_id !== creds.ilink_user_id) continue;
        if (msg?.message_type === 2) continue;

        const msgId = getMessageId(msg);
        if (msgId && state.recent_msg_ids.includes(msgId)) continue;
        if (msgId) {
          state.recent_msg_ids.push(msgId);
          if (state.recent_msg_ids.length > 200) {
            state.recent_msg_ids = state.recent_msg_ids.slice(-200);
          }
        }

        if (typeof msg?.context_token === 'string' && msg.context_token) {
          state.context_token = msg.context_token;
          state.token_send_count = 0;
          state.token_updated_at = Date.now();
          awaitingFreshToken = false;
        }
        state.proactive.last_user_msg_at = Date.now();
        state.proactive.unreplied_count = 0;
        saveState(state);

        const { text, hasUnsupportedOnly, hasEmptyVoice } = await extractInboundContent(
          msg,
          config,
          logger
        );

        if (text === '/clear' || text === '/clear-queue') {
          state.pending_pushes = [];
          saveState(state);
          await enqueueSend(() => sendTrackedText('已清空待补发推送队列。')).catch(() => {});
          continue;
        }

        if (state.pending_pushes.length > 0) {
          await enqueueSend(() => flushPendingPushes({ reservedQuota: 4 }));
        }

        if (!text) {
          if (hasEmptyVoice && state.context_token) {
            await enqueueSend(() =>
              sendTrackedText('这条语音没识别出文字，麻烦重说或打字。')
            ).catch(() => {});
          } else if (hasUnsupportedOnly && state.context_token) {
            await enqueueSend(() =>
              sendTrackedText(
                '目前支持文字、语音、图片和文件消息，暂不支持视频或其他特殊消息类型。'
              )
            ).catch(() => {});
          }
          continue;
        }

        if (text === '/help') {
          const helpText = [
            '可用快捷指令：',
            '• /new 或 /reset — 开启全新对话',
            `• /status — 查看桥接与 ${config.ombBotName} 连接状态`,
            '• /proactive — 查看主动模式状态',
            '• /proactive on / off — 开启或暂停主动找你/巡检',
            `• /proactive now — 立刻唤醒 ${config.ombBotName} 巡检一次`,
            '• /clear — 清空待补发推送队列',
            '• /help — 查看本帮助',
            '',
            `支持发送：文字、语音（自动转文字）、图片、各类文件；${config.ombBotName} 也能主动推送消息、图片和文件给你。`,
          ].join('\n');
          await enqueueSend(() => sendTrackedText(helpText)).catch(() => {});
          continue;
        }

        if (text === '/proactive' || text === '/proactive status') {
          const p = state.proactive;
          const nextLabel = p.next_checkin_at
            ? getZonedParts(p.next_checkin_at, config.proactiveTimezone).label
            : '待安排';
          const statusMsg = [
            `${config.ombBotName} 主动模式：${config.proactiveEnabled && p.enabled ? '已开启' : '已暂停'}`,
            `• 安静时段：${config.proactiveQuietStart}–${config.proactiveQuietEnd}`,
            `• 晨间简报：每天 ${config.proactiveBriefTime} 左右（今日${p.last_brief_day === getZonedParts(Date.now(), config.proactiveTimezone).day ? '已发' : '待发'}）`,
            `• 巡检频率：每 ${config.proactiveMinIntervalMin}–${config.proactiveMaxIntervalMin} 分钟随机一次`,
            `• 今日主动开口：${p.today_sent_count} 次`,
            `• 连续未回复计数：${p.unreplied_count}/${config.proactiveMaxUnreplied}`,
            `• 下次预计巡检：${nextLabel}`,
            '',
            '可用子指令：/proactive on | /proactive off | /proactive now',
          ].join('\n');
          await enqueueSend(() => sendTrackedText(statusMsg)).catch(() => {});
          continue;
        }

        if (text === '/proactive on') {
          state.proactive.enabled = true;
          state.proactive.unreplied_count = 0;
          state.proactive.next_checkin_at = pickNextCheckinAt(
            Date.now(),
            config.proactiveMinIntervalMin,
            config.proactiveMaxIntervalMin
          );
          saveState(state);
          await enqueueSend(() => sendTrackedText(`已开启 ${config.ombBotName} 主动模式。`)).catch(() => {});
          continue;
        }

        if (text === '/proactive off') {
          state.proactive.enabled = false;
          saveState(state);
          await enqueueSend(() =>
            sendTrackedText(`已暂停 ${config.ombBotName} 主动巡检与主动搭话（你随时发消息我仍会正常回复）。`)
          ).catch(() => {});
          continue;
        }

        if (text === '/proactive now') {
          await enqueueSend(() =>
            sendTrackedText(`正在唤醒 ${config.ombBotName} 做一次主动巡检，稍等片刻…`)
          ).catch(() => {});
          runProactiveTick({ force: true }).catch((err) => {
            logger.warn(`Manual proactive tick error: ${err.message}`);
          });
          continue;
        }

        if (text === '/status') {
          const bossOk = await checkBossReachable();
          const keepaliveLabel = state.last_keepalive_at
            ? getZonedParts(state.last_keepalive_at, config.proactiveTimezone).label
            : '待运行';
          const statusText = [
            `微信 ↔ ${config.ombBotName} 桥接状态：运行中`,
            `• 运行时长：${formatUptime(Date.now() - startedAt)}`,
            `• ${config.ombBotName} 服务 (127.0.0.1:8800)：${bossOk ? '在线正常' : '不可达，请检查 OpenMausBot'}`,
            `• 当前对话上下文：${state.boss_thread_id ? '已连接（可发 /new 重置）' : '新会话'}`,
            `• 当前通道配额：已发 ${state.token_send_count || 0}/${config.ilinkTokenMaxSends} 条`,
            `• 上次保活检查：${keepaliveLabel}（每 ${config.ilinkKeepaliveHours}h）`,
            `• 待补发推送：${state.pending_pushes.length} 条`,
          ].join('\n');
          await enqueueSend(() => sendTrackedText(statusText)).catch(() => {});
          continue;
        }

        if (text === '/new' || text === '/reset') {
          pendingTexts = [];
          if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }
          state.boss_thread_id = '';
          state.unacknowledged_pushes = [];
          saveState(state);
          await enqueueSend(() =>
            sendTrackedText(`已开启新对话，接下来的消息会作为新上下文发送给 ${config.ombBotName}。`)
          ).catch((e) => logger.warn(`Send /new ack failed: ${e.message}`));
          continue;
        }

        pendingTexts.push(text);
        scheduleFlush();
      }
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        handleSessionExpiry(err);
        break;
      }
      if (stopped) break;
      logger.warn(`getupdates error: ${err.message}; retrying in ${backoffMs}ms`);
      await sleep(backoffMs);
      backoffMs = Math.min(30000, backoffMs * 2);
    }
  }
}
