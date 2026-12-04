import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  cleanMarkdownForWeChat,
  extractReplyAttachments,
  packBubblesToLimit,
  replaceWeChatShortcodes,
  splitIntoWeChatBubbles,
  splitMessageChunks,
} from '../src/format.js';
import {
  assertSafeOutboundPath,
  checkIlinkSessionExpiry,
  decryptImageBuffer,
  encryptAes128Ecb,
  generateWechatUin,
  parseAesKey,
  SessionExpiredError,
} from '../src/ilink.js';
import { DatabaseSync } from 'node:sqlite';
import {
  formatNotificationForWeChat,
  isMatchingSyncDelivery,
  readTurnBotMessages,
  shouldForwardNotification,
} from '../src/omb-watcher.js';
import {
  collectContextFeeds,
  evaluateProactiveGate,
  hasActiveProactiveTasks,
  isInQuietHours,
  parseProactiveReply,
} from '../src/proactive.js';
import { prependPushContext } from '../src/push-context.js';
import { acquireInstanceLock, drainOutboxFiles, enqueueOutboxMessage } from '../src/storage.js';

test('cleanMarkdownForWeChat strips headings, bold, links, and code fences cleanly', () => {
  const input = [
    '### 今日汇总',
    '',
    '这是**重点**内容，详见[文档](https://example.com)。',
    '',
    '```js',
    'console.log("ok");',
    '```',
    '',
    '- 第一条',
    '- 第二条',
  ].join('\n');

  const out = cleanMarkdownForWeChat(input);
  assert.equal(out.includes('###'), false);
  assert.equal(out.includes('**'), false);
  assert.equal(out.includes('```'), false);
  assert.ok(out.includes('今日汇总'));
  assert.ok(out.includes('这是重点内容，详见文档 (https://example.com)。'));
  assert.ok(out.includes('• 第一条'));
});

test('splitMessageChunks splits on paragraph boundaries under maxLen', () => {
  const p1 = 'A'.repeat(1200);
  const p2 = 'B'.repeat(1200);
  const p3 = 'C'.repeat(500);
  const chunks = splitMessageChunks(`${p1}\n\n${p2}\n\n${p3}`, 2000);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0], p1);
  assert.equal(chunks[1], `${p2}\n\n${p3}`);
  for (const c of chunks) {
    assert.ok(c.length <= 2000);
  }
});

test('splitMessageChunks handles long unbroken text', () => {
  const longText = 'X'.repeat(4500);
  const chunks = splitMessageChunks(longText, 2000);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].length, 2000);
  assert.equal(chunks[1].length, 2000);
  assert.equal(chunks[2].length, 500);
});

test('generateWechatUin returns base64 of valid uint32 decimal string and varies', () => {
  const a = generateWechatUin();
  const b = generateWechatUin();
  const decodedA = Buffer.from(a, 'base64').toString('utf8');
  assert.match(decodedA, /^\d+$/);
  const n = Number(decodedA);
  assert.ok(n >= 0 && n <= 0xffffffff);
  assert.notEqual(a, b);
});

test('parseAesKey & decryptImageBuffer support all 3 iLink key encodings', () => {
  const key = crypto.randomBytes(16);
  const plaintext = Buffer.from('fake-jpeg-bytes-1234567890');
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);

  // 1) imageItem.aeskey (32-char hex)
  const k1 = parseAesKey({ aeskey: key.toString('hex') });
  assert.deepEqual(decryptImageBuffer(encrypted, k1), plaintext);

  // 2) imageItem.media.aes_key (base64 of 16 raw bytes)
  const k2 = parseAesKey({ media: { aes_key: key.toString('base64') } });
  assert.deepEqual(decryptImageBuffer(encrypted, k2), plaintext);

  // 3) imageItem.media.aes_key (base64 of 32-char hex ASCII)
  const hexB64 = Buffer.from(key.toString('hex'), 'ascii').toString('base64');
  const k3 = parseAesKey({ media: { aes_key: hexB64 } });
  assert.deepEqual(decryptImageBuffer(encrypted, k3), plaintext);
});

test('checkIlinkSessionExpiry throws SessionExpiredError on ret=-14 or errcode=-14', () => {
  assert.throws(() => checkIlinkSessionExpiry({ ret: -14 }), SessionExpiredError);
  assert.throws(() => checkIlinkSessionExpiry({ errcode: -14 }), SessionExpiredError);
  assert.doesNotThrow(() => checkIlinkSessionExpiry({ ret: 0, msgs: [] }));
});

test('splitIntoWeChatBubbles keeps multi-paragraph reply in 1 bubble under maxLen', () => {
  const sample =
    '有的，桌面上有个「风格测试」文件夹，里面装的是……让我看看。\n\n' +
    '有的，「风格测试」文件夹就在桌面上，里面 36 张图，大部分是今天（12-02）下午 4 点前后放进去的截图，另外有几张是更早的素材图。要打开看某几张吗？';
  const bubbles = splitIntoWeChatBubbles(sample, 2000);
  assert.deepEqual(bubbles, [sample]);
});

test('splitIntoWeChatBubbles keeps lead-in, bullet list, and trailing question in 1 bubble', () => {
  const sample = '已处理完成，结果如下：\n\n- 第一项\n- 第二项\n- 第三项\n\n还需要别的操作吗？';
  const bubbles = splitIntoWeChatBubbles(sample, 2000);
  assert.deepEqual(bubbles, [
    '已处理完成，结果如下：\n\n• 第一项\n• 第二项\n• 第三项\n\n还需要别的操作吗？',
  ]);
});

test('splitIntoWeChatBubbles keeps fenced code block with blank lines and prose in 1 bubble', () => {
  const sample = '代码如下：\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n你可以直接复制使用。';
  const bubbles = splitIntoWeChatBubbles(sample, 2000);
  assert.deepEqual(bubbles, [
    '代码如下：\n\nconst a = 1;\n\nconst b = 2;\n\n你可以直接复制使用。',
  ]);
});

test('splitIntoWeChatBubbles does not split trailing transition or quoted questions', () => {
  const withTransition =
    '今天下午 4 点前的截图都已经整理好放到桌面文件夹里了。不过有两张图稍微有点模糊。';
  assert.deepEqual(splitIntoWeChatBubbles(withTransition, 2000), [withTransition]);

  const withQuotedQ = '我刚刚问了朋友「要打开看某几张吗？」然后等他回复。';
  assert.deepEqual(splitIntoWeChatBubbles(withQuotedQ, 2000), [withQuotedQ]);
});

test('splitIntoWeChatBubbles still chunks blocks over 2000 chars', () => {
  const longPara = '测试内容。'.repeat(500);
  const bubbles = splitIntoWeChatBubbles(longPara, 2000);
  assert.ok(bubbles.length >= 2);
  for (const b of bubbles) {
    assert.ok(b.length <= 2000);
  }
});

test('splitIntoWeChatBubbles splits multi-paragraph message over 1900 chars at paragraph boundary', () => {
  const p1 = '第一段内容。'.repeat(200);
  const p2 = '第二段内容。'.repeat(200);
  const bubbles = splitIntoWeChatBubbles(`${p1}\n\n${p2}`, 1900);
  assert.equal(bubbles.length, 2);
  assert.equal(bubbles[0], p1);
  assert.equal(bubbles[1], p2);
  for (const b of bubbles) {
    assert.ok(b.length <= 1900);
  }
});

test('shouldForwardNotification & formatNotificationForWeChat filter and format properly', () => {
  const bossId = 'boss-1';
  assert.equal(shouldForwardNotification({ kind: 'done', bot_id: bossId }, bossId), false);
  assert.equal(shouldForwardNotification({ kind: 'mention', bot_id: bossId }, bossId), true);
  assert.equal(shouldForwardNotification({ kind: 'brief', bot_id: bossId }, bossId), true);
  assert.equal(shouldForwardNotification({ kind: 'mention', bot_id: 'other-bot' }, bossId), false);
  assert.equal(
    shouldForwardNotification({ kind: 'routine-failed', bot_id: 'other-bot' }, bossId),
    true
  );

  assert.equal(
    formatNotificationForWeChat(
      { kind: 'mention', bot_id: bossId, body: '短摘要...' },
      '完整邮件巡检正文内容',
      bossId
    ),
    '完整邮件巡检正文内容'
  );
  assert.equal(
    formatNotificationForWeChat(
      { kind: 'routine-failed', bot_id: 'other-bot', bot_name: 'Ivy', body: 'fetch failed' },
      '',
      bossId
    ),
    '【Ivy 故障告警】\nfetch failed'
  );
});

test('enqueueOutboxMessage & drainOutboxFiles round-trip', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-outbox-'));
  try {
    const { id } = enqueueOutboxMessage(tmpDir, { text: '测试主动推送', source: 'cli' });
    assert.ok(id);
    const items = drainOutboxFiles(tmpDir);
    assert.equal(items.length, 1);
    assert.equal(items[0].text, '测试主动推送');
    assert.equal(items[0].source, 'cli');
    assert.deepEqual(drainOutboxFiles(tmpDir), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('prependPushContext attaches recent pushes and ignores expired ones', () => {
  const now = Date.now();
  assert.equal(prependPushContext('好，帮我处理', [], now), '好，帮我处理');

  const pushes = [
    { id: 'old', text: '太久之前的消息', sent_at: now - 3 * 3600 * 1000 },
    { id: 'new', text: 'Google Cloud 项目月底前可恢复', sent_at: now - 60 * 1000 },
  ];
  const out = prependPushContext('帮我看看怎么恢复', pushes, now);
  assert.ok(out.includes('Google Cloud 项目月底前可恢复'));
  assert.ok(!out.includes('太久之前的消息'));
  assert.ok(out.endsWith('帮我看看怎么恢复'));
});

test('extractReplyAttachments extracts image/file tags and cleans text', () => {
  const raw = [
    '截图和报告都整理好了：',
    '',
    '[发送图片: "C:\\temp\\a.png"]',
    '[发送文件：C:\\temp\\report.pdf]',
    '',
    '你看下是否合适？',
  ].join('\n');

  const { textWithoutTags, attachments } = extractReplyAttachments(raw);
  assert.deepEqual(attachments, [
    { kind: 'image', filePath: 'C:\\temp\\a.png' },
    { kind: 'file', filePath: 'C:\\temp\\report.pdf' },
  ]);
  assert.equal(textWithoutTags, '截图和报告都整理好了：\n\n你看下是否合适？');
});

test('assertSafeOutboundPath blocks sensitive files and accepts normal files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-safe-'));
  try {
    const envFile = path.join(tmpDir, '.env');
    const keyFile = path.join(tmpDir, 'secret.pem');
    const okFile = path.join(tmpDir, 'hello.png');
    fs.writeFileSync(envFile, 'SECRET=1');
    fs.writeFileSync(keyFile, 'KEY');
    fs.writeFileSync(okFile, 'PNGDATA');

    assert.throws(() => assertSafeOutboundPath(envFile, 'file'), /敏感文件/);
    assert.throws(() => assertSafeOutboundPath(keyFile, 'file'), /敏感文件/);
    assert.equal(assertSafeOutboundPath(okFile, 'image'), path.resolve(okFile));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('encryptAes128Ecb round-trips with decryptImageBuffer', () => {
  const key = crypto.randomBytes(16);
  const plain = Buffer.from('hello-wechat-media-payload');
  const encrypted = encryptAes128Ecb(plain, key);
  assert.notDeepEqual(encrypted, plain);
  assert.deepEqual(decryptImageBuffer(encrypted, key), plain);
});

test('enqueueOutboxMessage & drainOutboxFiles preserve attachment-only pushes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-outbox-att-'));
  try {
    enqueueOutboxMessage(tmpDir, {
      text: '',
      source: 'cli',
      attachments: [{ kind: 'image', filePath: 'C:\\temp\\x.png' }],
    });
    const items = drainOutboxFiles(tmpDir);
    assert.equal(items.length, 1);
    assert.equal(items[0].text, '');
    assert.deepEqual(items[0].attachments, [{ kind: 'image', filePath: 'C:\\temp\\x.png' }]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isInQuietHours handles both same-day (01:00-09:30) and cross-midnight (23:00-08:00)', () => {
  // 02:30 Asia/Shanghai
  const t0230 = Date.parse('2026-12-02T02:30:00+08:00');
  const t0930 = Date.parse('2026-12-02T09:30:00+08:00');
  const t0030 = Date.parse('2026-12-02T00:30:00+08:00');
  assert.equal(isInQuietHours(t0230, '01:00', '09:30', 'Asia/Shanghai'), true);
  assert.equal(isInQuietHours(t0930, '01:00', '09:30', 'Asia/Shanghai'), false);
  assert.equal(isInQuietHours(t0030, '01:00', '09:30', 'Asia/Shanghai'), false);

  const t2330 = Date.parse('2026-12-02T23:30:00+08:00');
  assert.equal(isInQuietHours(t2330, '23:00', '08:00', 'Asia/Shanghai'), true);
  assert.equal(isInQuietHours(t0230, '23:00', '08:00', 'Asia/Shanghai'), true);
  assert.equal(isInQuietHours(t0930, '23:00', '08:00', 'Asia/Shanghai'), false);
});

test('evaluateProactiveGate enforces quiet hours, cooldown, unreplied mute, and manual force', () => {
  const baseConfig = {
    proactiveEnabled: true,
    proactiveTimezone: 'Asia/Shanghai',
    proactiveQuietStart: '01:00',
    proactiveQuietEnd: '09:30',
    proactiveBriefTime: '10:30',
    proactiveDailyLimit: 0,
    proactiveActiveCooldownMin: 15,
    proactiveMaxUnreplied: 2,
    proactiveUnrepliedGapMin: 120,
  };
  const makeState = (overrides = {}) => ({
    proactive: {
      enabled: true,
      last_user_msg_at: 0,
      last_wakeup_at: 0,
      last_proactive_sent_at: 0,
      next_checkin_at: 1,
      last_brief_day: '2026-12-02',
      today_day: '2026-12-02',
      today_sent_count: 0,
      unreplied_count: 0,
      ...overrides,
    },
  });

  const t1100 = Date.parse('2026-12-02T11:00:00+08:00');
  const t0300 = Date.parse('2026-12-02T03:00:00+08:00');

  // Quiet hours
  assert.equal(
    evaluateProactiveGate({ config: baseConfig, state: makeState(), now: t0300 }).reason,
    'quiet_hours'
  );

  // Recent chat cooldown (10 min ago)
  assert.equal(
    evaluateProactiveGate({
      config: baseConfig,
      state: makeState({ last_user_msg_at: t1100 - 10 * 60000 }),
      now: t1100,
    }).reason,
    'recent_chat'
  );

  // Morning brief triggers once after 10:30
  const briefRes = evaluateProactiveGate({
    config: baseConfig,
    state: makeState({ last_brief_day: '2026-12-01' }),
    now: t1100,
  });
  assert.equal(briefRes.shouldWake, true);
  assert.equal(briefRes.mode, 'morning_brief');

  // 2 unreplied without board tasks -> muted
  assert.equal(
    evaluateProactiveGate({
      config: baseConfig,
      state: makeState({ unreplied_count: 2 }),
      now: t1100,
      hasPendingBoardTasks: false,
    }).reason,
    'muted_no_board_tasks'
  );

  // 2 unreplied WITH board tasks -> wakes silently (canMessageUser=false)
  const silentRes = evaluateProactiveGate({
    config: baseConfig,
    state: makeState({ unreplied_count: 2 }),
    now: t1100,
    hasPendingBoardTasks: true,
  });
  assert.equal(silentRes.shouldWake, true);
  assert.equal(silentRes.canMessageUser, false);

  // Force override
  const manualRes = evaluateProactiveGate({
    config: baseConfig,
    state: makeState({ unreplied_count: 2 }),
    now: t0300,
    force: true,
  });
  assert.equal(manualRes.shouldWake, true);
  assert.equal(manualRes.canMessageUser, true);
  assert.equal(manualRes.mode, 'manual');
});

test('parseProactiveReply, collectContextFeeds, and hasActiveProactiveTasks work as expected', () => {
  assert.equal(parseProactiveReply('[SILENT]').silent, true);
  assert.equal(parseProactiveReply('  [SILENT] \n').silent, true);
  assert.equal(parseProactiveReply('').silent, true);
  assert.deepEqual(parseProactiveReply('刚看完今天的新闻'), {
    silent: false,
    text: '刚看完今天的新闻',
  });
  assert.deepEqual(
    parseProactiveReply('[SILENT]\n\n都十二点半了还没动静呢', { canMessageUser: true }),
    { silent: false, text: '都十二点半了还没动静呢' }
  );
  assert.deepEqual(
    parseProactiveReply('[SILENT]\n\n都十二点半了还没动静呢', { canMessageUser: false }),
    { silent: true, text: '' }
  );

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-ws-'));
  try {
    fs.mkdirSync(path.join(tmpWs, 'context-feeds'), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, 'context-feeds', 'README.md'), 'ignore me');
    fs.writeFileSync(path.join(tmpWs, 'context-feeds', 'wechat.md'), '今天群里讨论了新项目');
    fs.writeFileSync(
      path.join(tmpWs, 'PROACTIVE.md'),
      '# Board\n\n## 正在跟进的事项\n- 跟进 API 配额问题\n'
    );
    assert.equal(hasActiveProactiveTasks(tmpWs), true);
    const feeds = collectContextFeeds(tmpWs);
    assert.ok(feeds.includes('今天群里讨论了新项目'));
    assert.ok(!feeds.includes('ignore me'));

    const longContent = `HEAD_MARKER_${'A'.repeat(2600)}_TAIL_MARKER`;
    fs.writeFileSync(path.join(tmpWs, 'context-feeds', 'fanear.md'), longContent);
    const feedsLong = collectContextFeeds(tmpWs);
    assert.ok(feedsLong.includes('HEAD_MARKER_'));
    assert.ok(!feedsLong.includes('TAIL_MARKER'));
    assert.ok(feedsLong.length <= 6000);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('omb-watcher forwards async done/question on WeChat threads and deduplicates sync replies', () => {
  const bossId = 'boss-1';
  const wxThreads = new Set(['wx-thread-1']);

  // Desktop thread done stays blocked; WeChat thread done & question are forwarded
  assert.equal(
    shouldForwardNotification({ kind: 'done', bot_id: bossId, thread_id: 'desktop-1' }, bossId, wxThreads),
    false
  );
  assert.equal(
    shouldForwardNotification({ kind: 'done', bot_id: bossId, thread_id: 'wx-thread-1' }, bossId, wxThreads),
    true
  );
  assert.equal(
    shouldForwardNotification({ kind: 'question', bot_id: bossId, thread_id: 'wx-thread-1' }, bossId, wxThreads),
    true
  );

  // Sync delivery dedup: matching time/snippet is skipped, later async follow-up is NOT skipped
  const syncDeliveries = [
    { threadId: 'wx-thread-1', deliveredAt: 100000, snippet: '已派给检查死活去点名了，回来报你' },
  ];
  assert.equal(
    isMatchingSyncDelivery(
      { kind: 'done', thread_id: 'wx-thread-1', at: 100500, body: '已派给检查死活去点名了' },
      '',
      syncDeliveries
    ),
    true
  );
  assert.equal(
    isMatchingSyncDelivery(
      { kind: 'done', thread_id: 'wx-thread-1', at: 220000, body: '点名完了，朋友：活着的 5 个' },
      '',
      syncDeliveries
    ),
    false
  );

  // Placeholder tags in documentation quotes are ignored
  const docQuote = '用法示例：[发送图片: 路径] 和 [发送文件: <path>]';
  const parsed = extractReplyAttachments(docQuote);
  assert.deepEqual(parsed.attachments, []);
  assert.equal(parsed.textWithoutTags, docQuote);
});

test('readTurnBotMessages streams intermediate bot segments in order without duplicates', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-stream-'));
  const dbPath = path.join(tmpDir, 'messages.db');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE messages (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      json TEXT NOT NULL,
      PRIMARY KEY (thread_id, id)
    )`);
    const ins = db.prepare(
      'INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    // Earlier turn
    ins.run('t1', 'u0', 1000, 'user', 'text', 'old', '{}');
    ins.run('t1', 'b0', 1100, 'bot', 'text', 'old reply', '{}');
    // Current turn
    ins.run('t1', 'u1', 2000, 'user', 'text', '查一下', '{}');
    ins.run('t1', 'b1', 2100, 'bot', 'text', '我去查一下', '{}');
    ins.run('t1', 'a1', 2200, 'bot', 'activity', null, '{}');
    db.close();

    const seen = new Set();
    const r1 = readTurnBotMessages({ dbPath, threadId: 't1', seenMsgIds: seen });
    assert.equal(r1.anchorAt, 2000);
    assert.equal(r1.newMessages.length, 1);
    assert.equal(r1.newMessages[0].text, '我去查一下');
    seen.add(r1.newMessages[0].id);

    // Boss finishes tools and writes final segment
    const db2 = new DatabaseSync(dbPath);
    db2
      .prepare(
        'INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run('t1', 'b2', 3500, 'bot', 'text', '查完了，一切正常', '{}');
    db2.close();

    const r2 = readTurnBotMessages({
      dbPath,
      threadId: 't1',
      afterUserAt: r1.anchorAt,
      seenMsgIds: seen,
    });
    assert.equal(r2.newMessages.length, 1);
    assert.equal(r2.newMessages[0].text, '查完了，一切正常');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('packBubblesToLimit keeps <=6 bubbles untouched and packs 45-item news into <=6 bubbles', () => {
  const short = ['a', 'b', 'c'];
  assert.deepEqual(packBubblesToLimit(short, 6, 1900), short);

  const newsItems = Array.from({ length: 45 }, (_, i) => `${i + 1}. 新闻标题与摘要内容：${'测试'.repeat(60)}`);
  const packed = packBubblesToLimit(newsItems, 6, 1900);
  assert.ok(packed.length <= 6, `Expected <=6 bubbles, got ${packed.length}`);
  for (const b of packed) {
    assert.ok(b.length <= 1900, `Bubble exceeded 1900 chars: ${b.length}`);
  }

  const tightened = packBubblesToLimit(['第一段', '第二段', '第三段'], 1, 1900);
  assert.equal(tightened.length, 1);
  assert.equal(tightened[0], '第一段\n\n第二段\n\n第三段');
});

test('replaceWeChatShortcodes converts WeChat bracket codes to Unicode emojis while preserving unknown tags and code blocks', () => {
  assert.equal(
    replaceWeChatShortcodes('朋友呀[旺柴]，真拿你没办法[捂脸][破涕为笑][自定义标签]'),
    '朋友呀🐶，真拿你没办法🤦😂[自定义标签]'
  );

  const msg = '放心吧[旺柴]\n\n```js\nconst tag = "[旺柴]";\n```\n\n搞定[OK]';
  const bubbles = splitIntoWeChatBubbles(msg, 2000);
  assert.deepEqual(bubbles, ['放心吧🐶\n\nconst tag = "[旺柴]";\n\n搞定👌']);
});

test('readTurnBotMessages respects minUserAt and ignores prior-turn replies', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-minuser-'));
  const dbPath = path.join(tmpDir, 'messages.db');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE messages (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      json TEXT NOT NULL,
      PRIMARY KEY (thread_id, id)
    )`);
    const ins = db.prepare(
      'INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    ins.run('t1', 'u0', 1000, 'user', 'text', 'old', '{}');
    ins.run('t1', 'b0', 1100, 'bot', 'text', 'old reply', '{}');
    db.close();

    const r = readTurnBotMessages({ dbPath, threadId: 't1', minUserAt: 5000 });
    assert.equal(r.anchorAt, 0);
    assert.deepEqual(r.newMessages, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isMatchingSyncDelivery normalizes Markdown in fullText when matching sync snippet', () => {
  const syncDeliveries = [
    { threadId: 't1', deliveredAt: 100000, snippet: '重点内容已整理完毕，请查收' },
  ];
  assert.equal(
    isMatchingSyncDelivery(
      { kind: 'done', thread_id: 't1', at: 130000, body: '摘要' },
      '### **重点内容**已整理完毕，请查收',
      syncDeliveries
    ),
    true
  );
});

test('assertSafeOutboundPath blocks credentials.bin', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-cred-'));
  try {
    const binFile = path.join(tmpDir, 'credentials.bin');
    fs.writeFileSync(binFile, 'SECRET');
    assert.throws(() => assertSafeOutboundPath(binFile, 'file'), /敏感文件/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('omb-watcher forwards brief/notice/mention from extraForwardBotIds while ignoring unrelated done', () => {
  const wechatBotId = 'wechat-bot-1';
  const bossBotId = 'boss-chief-1';
  const extraIds = [bossBotId];

  assert.equal(
    shouldForwardNotification({ kind: 'brief', bot_id: bossBotId }, wechatBotId, new Set(), extraIds),
    true
  );
  assert.equal(
    shouldForwardNotification({ kind: 'notice', bot_id: bossBotId }, wechatBotId, new Set(), extraIds),
    true
  );
  assert.equal(
    shouldForwardNotification({ kind: 'mention', bot_id: bossBotId }, wechatBotId, new Set(), extraIds),
    true
  );
  assert.equal(
    shouldForwardNotification(
      { kind: 'done', bot_id: bossBotId, thread_id: 'boss-desktop-thread' },
      wechatBotId,
      new Set(['wx-thread-1']),
      extraIds
    ),
    false
  );
  assert.equal(
    shouldForwardNotification({ kind: 'brief', bot_id: 'other-worker' }, wechatBotId, new Set(), extraIds),
    false
  );

  assert.equal(
    formatNotificationForWeChat(
      { kind: 'brief', bot_id: bossBotId, bot_name: 'Boss', body: '邮件巡检摘要' },
      '',
      wechatBotId,
      extraIds
    ),
    '【Boss 简报】\n邮件巡检摘要'
  );
  assert.equal(
    formatNotificationForWeChat(
      { kind: 'notice', bot_id: wechatBotId, bot_name: 'WeChatBot', body: '提醒内容' },
      '',
      wechatBotId,
      extraIds
    ),
    '【WeChatBot 提醒】\n提醒内容'
  );
});

test('acquireInstanceLock prevents duplicate live locks and reclaims stale dead-pid locks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-lock-'));
  const lockFile = path.join(tmpDir, 'bridge.lock');
  try {
    // Stale lock from dead PID should be reclaimed
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999 }), 'utf8');
    const first = acquireInstanceLock(lockFile);
    assert.equal(first.ok, true);

    // Live lock held by another PID should block acquisition
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid || 4 }), 'utf8');
    const blocked = acquireInstanceLock(lockFile);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.holderPid > 0);

    // Restore ownership to current process and release cleanly
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }), 'utf8');
    first.release();
    assert.equal(fs.existsSync(lockFile), false);

    const reacquired = acquireInstanceLock(lockFile);
    assert.equal(reacquired.ok, true);
    reacquired.release();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
