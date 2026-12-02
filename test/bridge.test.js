import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  cleanMarkdownForWeChat,
  extractReplyAttachments,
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
import {
  formatNotificationForWeChat,
  shouldForwardNotification,
} from '../src/omb-watcher.js';
import { prependPushContext } from '../src/push-context.js';
import { drainOutboxFiles, enqueueOutboxMessage } from '../src/storage.js';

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

test('splitIntoWeChatBubbles splits user Boss example into 3 natural bubbles', () => {
  const sample =
    '有的，桌面上有个「风格测试」文件夹，里面装的是……让我看看。\n\n' +
    '有的，「风格测试」文件夹就在桌面上，里面 36 张图，大部分是今天（12-02）下午 4 点前后放进去的截图，另外有几张是更早的素材图。要打开看某几张吗？';
  const bubbles = splitIntoWeChatBubbles(sample, 2000);
  assert.deepEqual(bubbles, [
    '有的，桌面上有个「风格测试」文件夹，里面装的是……让我看看。',
    '有的，「风格测试」文件夹就在桌面上，里面 36 张图，大部分是今天（12-02）下午 4 点前后放进去的截图，另外有几张是更早的素材图。',
    '要打开看某几张吗？',
  ]);
});

test('splitIntoWeChatBubbles keeps lead-in and bullet list intact in one bubble', () => {
  const sample = '已处理完成，结果如下：\n\n- 第一项\n- 第二项\n- 第三项\n\n还需要别的操作吗？';
  const bubbles = splitIntoWeChatBubbles(sample, 2000);
  assert.deepEqual(bubbles, [
    '已处理完成，结果如下：\n• 第一项\n• 第二项\n• 第三项',
    '还需要别的操作吗？',
  ]);
});

test('splitIntoWeChatBubbles keeps fenced code block with blank lines intact', () => {
  const sample = '代码如下：\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n你可以直接复制使用。';
  const bubbles = splitIntoWeChatBubbles(sample, 2000);
  assert.deepEqual(bubbles, [
    '代码如下：\nconst a = 1;\n\nconst b = 2;',
    '你可以直接复制使用。',
  ]);
});

test('splitIntoWeChatBubbles splits trailing transition but ignores quoted questions', () => {
  const withTransition =
    '今天下午 4 点前的截图都已经整理好放到桌面文件夹里了。不过有两张图稍微有点模糊。';
  assert.deepEqual(splitIntoWeChatBubbles(withTransition, 2000), [
    '今天下午 4 点前的截图都已经整理好放到桌面文件夹里了。',
    '不过有两张图稍微有点模糊。',
  ]);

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
