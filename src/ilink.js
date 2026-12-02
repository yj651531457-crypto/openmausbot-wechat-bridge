import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import {
  clearSessionExpiredNotice,
  ensureDataDirs,
  loadState,
  saveCredentials,
  saveState,
} from './storage.js';

const CDN_DOWNLOAD_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c/download';
const CDN_UPLOAD_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c/upload';
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const SENSITIVE_BASENAMES = new Set([
  '.env',
  'credentials.json',
  'credentials.bin',
  'bot-api.json',
  'id_rsa',
  'id_ed25519',
]);

export class SessionExpiredError extends Error {
  constructor(message, code = -14) {
    super(message);
    this.name = 'SessionExpiredError';
    this.code = code;
  }
}

export class DeliveryError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'DeliveryError';
    this.code = code;
  }
}

/**
 * Generate a fresh X-WECHAT-UIN header: random uint32 decimal string encoded in Base64.
 */
export function generateWechatUin() {
  const num = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(num), 'utf8').toString('base64');
}

export function buildBusinessHeaders(botToken) {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${botToken}`,
    'X-WECHAT-UIN': generateWechatUin(),
  };
}

export function checkIlinkSessionExpiry(data) {
  if (!data || typeof data !== 'object') return;
  if (data.ret === -14 || data.errcode === -14) {
    throw new SessionExpiredError(
      `iLink session expired (ret=${data.ret}, errcode=${data.errcode}, errmsg=${data.errmsg || ''})`
    );
  }
}

export async function getBotQrCode(ilinkBaseUrl) {
  const url = `${ilinkBaseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'iLink-App-ClientVersion': '1' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`get_bot_qrcode HTTP ${res.status}`);
  }
  return res.json();
}

export async function getQrCodeStatus(ilinkBaseUrl, qrcode) {
  const url = `${ilinkBaseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'iLink-App-ClientVersion': '1' },
    signal: AbortSignal.timeout(40000),
  });
  if (!res.ok) {
    throw new Error(`get_qrcode_status HTTP ${res.status}`);
  }
  return res.json();
}

export async function performQrLogin(config, logger) {
  ensureDataDirs();
  const qrPngPath = path.join(config.dataDir, 'login-qr.png');
  const maxRefreshes = 5;

  for (let attempt = 1; attempt <= maxRefreshes; attempt++) {
    const qrData = await getBotQrCode(config.ilinkBaseUrl);
    if (!qrData?.qrcode || !qrData?.qrcode_img_content) {
      throw new Error(`Unexpected get_bot_qrcode response: ${JSON.stringify(qrData)}`);
    }

    const terminalQr = await QRCode.toString(qrData.qrcode_img_content, {
      type: 'terminal',
      small: true,
    });
    await QRCode.toFile(qrPngPath, qrData.qrcode_img_content, {
      width: 360,
      margin: 2,
    });

    console.log('\n================ 微信 ClawBot 扫码登录 ================');
    console.log(terminalQr);
    console.log(`二维码图片已同步保存至: ${qrPngPath}`);
    console.log('请使用个人微信扫描上方二维码（或在手机/电脑打开 login-qr.png）并确认登录...');
    console.log('=======================================================\n');
    logger.info(`QR login initialized (attempt ${attempt}/${maxRefreshes}), PNG saved at ${qrPngPath}`);

    let scanNotified = false;
    while (true) {
      const statusData = await getQrCodeStatus(config.ilinkBaseUrl, qrData.qrcode);
      const st = statusData?.status;

      if (st === 'wait') {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }

      if (st === 'scaned') {
        if (!scanNotified) {
          logger.info('二维码已扫描，请在手机微信上点击「确认登录」...');
          scanNotified = true;
        }
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }

      if (st === 'confirmed') {
        if (!statusData.bot_token || !statusData.ilink_user_id) {
          throw new Error(`QR confirmed but missing credentials: ${JSON.stringify(statusData)}`);
        }
        const saved = saveCredentials({
          bot_token: statusData.bot_token,
          baseurl: statusData.baseurl || config.ilinkBaseUrl,
          ilink_bot_id: statusData.ilink_bot_id || '',
          ilink_user_id: statusData.ilink_user_id,
        });
        logger.addSecret(saved.bot_token);

        // Reset stale sync cursor on fresh login
        const state = loadState();
        state.get_updates_buf = '';
        saveState(state);
        clearSessionExpiredNotice();

        logger.info(`微信登录成功！已绑定账号: ${saved.ilink_user_id}，凭证已以受限权限保存。`);
        return saved;
      }

      if (st === 'expired') {
        logger.warn('二维码已过期，正在自动刷新新的二维码...');
        break;
      }

      // Unknown or transient status
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  throw new Error('二维码连续多次过期，请重新运行登录脚本。');
}

export async function postIlink(creds, config, apiPath, body, timeoutMs = 15000) {
  const baseUrl = (creds.baseurl || config.ilinkBaseUrl).replace(/\/+$/, '');
  const url = `${baseUrl}${apiPath}`;
  const payload = {
    ...body,
    base_info: {
      channel_version: config.ilinkChannelVersion,
    },
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: buildBusinessHeaders(creds.bot_token),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`iLink ${apiPath} HTTP ${res.status}: ${text.slice(0, 200)}`);
  }

  const data = await res.json();
  checkIlinkSessionExpiry(data);
  return data;
}

export async function getUpdates(creds, config, getUpdatesBuf, timeoutMs) {
  return postIlink(
    creds,
    config,
    '/ilink/bot/getupdates',
    { get_updates_buf: getUpdatesBuf || '' },
    timeoutMs
  );
}

export async function getConfig(creds, config, ilinkUserId, contextToken) {
  return postIlink(
    creds,
    config,
    '/ilink/bot/getconfig',
    {
      ilink_user_id: ilinkUserId,
      ...(contextToken ? { context_token: contextToken } : {}),
    },
    10000
  );
}

export async function sendTyping(creds, config, ilinkUserId, typingTicket, status) {
  return postIlink(
    creds,
    config,
    '/ilink/bot/sendtyping',
    {
      ilink_user_id: ilinkUserId,
      typing_ticket: typingTicket,
      status,
    },
    10000
  );
}

export async function sendMessage(creds, config, toUserId, contextToken, text) {
  const data = await postIlink(
    creds,
    config,
    '/ilink/bot/sendmessage',
    {
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: crypto.randomUUID(),
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [
          {
            type: 1,
            text_item: {
              text,
            },
          },
        ],
      },
    },
    15000
  );

  if (
    (data?.ret !== undefined && data.ret !== 0) ||
    (data?.errcode !== undefined && data.errcode !== 0)
  ) {
    const code = data.ret ?? data.errcode;
    throw new DeliveryError(
      `iLink sendmessage rejected (ret=${data.ret}, errcode=${data.errcode}, errmsg=${data.errmsg || ''})`,
      code
    );
  }
  return data;
}

/**
 * Parse 16-byte AES-128-ECB key from iLink image_item across known encodings:
 * 1) imageItem.aeskey (32-char hex string)
 * 2) imageItem.media.aes_key (base64 of 16 raw bytes, or base64 of 32-char hex ASCII, or 32-char hex)
 */
export function parseAesKey(imageItem) {
  const rawHex = typeof imageItem?.aeskey === 'string' ? imageItem.aeskey.trim() : '';
  if (/^[0-9a-fA-F]{32}$/.test(rawHex)) {
    return Buffer.from(rawHex, 'hex');
  }

  const mediaKey = typeof imageItem?.media?.aes_key === 'string' ? imageItem.media.aes_key.trim() : '';
  if (!mediaKey) {
    throw new Error('Missing aes_key in image_item');
  }

  if (/^[0-9a-fA-F]{32}$/.test(mediaKey)) {
    return Buffer.from(mediaKey, 'hex');
  }

  const decoded = Buffer.from(mediaKey, 'base64');
  if (decoded.length === 16) {
    return decoded;
  }
  if (decoded.length === 32) {
    const asAscii = decoded.toString('ascii');
    if (/^[0-9a-fA-F]{32}$/.test(asAscii)) {
      return Buffer.from(asAscii, 'hex');
    }
  }
  throw new Error(`Unsupported aes_key format (decoded length=${decoded.length})`);
}

function detectImageExtension(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    return '.png';
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'GIF8') return '.gif';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  return '.jpg';
}

export function decryptAes128Ecb(encryptedBuf, keyBuf) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', keyBuf, null);
  return Buffer.concat([decipher.update(encryptedBuf), decipher.final()]);
}

export const decryptImageBuffer = decryptAes128Ecb;

export function encryptAes128Ecb(plainBuf, keyBuf) {
  const cipher = crypto.createCipheriv('aes-128-ecb', keyBuf, null);
  return Buffer.concat([cipher.update(plainBuf), cipher.final()]);
}

export function assertSafeOutboundPath(filePath, kind = 'file') {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('附件路径不能为空');
  }
  const resolved = path.resolve(filePath.trim());
  const lower = resolved.toLowerCase();
  const base = path.basename(lower);

  if (
    SENSITIVE_BASENAMES.has(base) ||
    base.startsWith('.env.') ||
    /\.(key|pem|p12|pfx)$/i.test(base) ||
    lower.includes('\\.ssh\\') ||
    lower.includes('/.ssh/')
  ) {
    throw new Error(`出于安全限制，禁止发送敏感文件: ${path.basename(resolved)}`);
  }

  if (!fs.existsSync(resolved)) {
    throw new Error(`文件不存在: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`目标不是普通文件: ${resolved}`);
  }
  const maxBytes = kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
  if (stat.size > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    throw new Error(`文件过大（超过 ${limitMb}MB 上限）: ${path.basename(resolved)}`);
  }
  return resolved;
}

export async function downloadAndDecryptImage(imageItem, mediaDir) {
  const encryptParam = imageItem?.media?.encrypt_query_param;
  if (!encryptParam) {
    throw new Error('Missing encrypt_query_param in image_item.media');
  }
  const keyBuf = parseAesKey(imageItem);
  const url = `${CDN_DOWNLOAD_BASE}?encrypted_query_param=${encodeURIComponent(encryptParam)}`;
  const res = await fetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    throw new Error(`CDN image download HTTP ${res.status}`);
  }
  const encryptedBuf = Buffer.from(await res.arrayBuffer());
  const plainBuf = decryptAes128Ecb(encryptedBuf, keyBuf);
  const ext = detectImageExtension(plainBuf);
  fs.mkdirSync(mediaDir, { recursive: true });
  const filename = `wx-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
  const outPath = path.join(mediaDir, filename);
  fs.writeFileSync(outPath, plainBuf);
  return outPath;
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'file.bin'));
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return cleaned || 'file.bin';
}

export async function downloadAndDecryptFile(fileItem, mediaDir) {
  const encryptParam = fileItem?.media?.encrypt_query_param;
  if (!encryptParam) {
    throw new Error('Missing encrypt_query_param in file_item.media');
  }
  const keyBuf = parseAesKey(fileItem);
  const url = `${CDN_DOWNLOAD_BASE}?encrypted_query_param=${encodeURIComponent(encryptParam)}`;
  const res = await fetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    throw new Error(`CDN file download HTTP ${res.status}`);
  }
  const encryptedBuf = Buffer.from(await res.arrayBuffer());
  const plainBuf = decryptAes128Ecb(encryptedBuf, keyBuf);
  const safeName = sanitizeFilename(fileItem.file_name);
  fs.mkdirSync(mediaDir, { recursive: true });
  const filename = `wx-${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safeName}`;
  const outPath = path.join(mediaDir, filename);
  fs.writeFileSync(outPath, plainBuf);
  return { outPath, fileName: safeName, size: plainBuf.length };
}

export async function uploadMediaToCdn(creds, config, toUserId, filePath, mediaType) {
  const plainBuf = fs.readFileSync(filePath);
  const rawsize = plainBuf.length;
  const rawfilemd5 = crypto.createHash('md5').update(plainBuf).digest('hex');
  const aesKeyBuf = crypto.randomBytes(16);
  const aesKeyHex = aesKeyBuf.toString('hex');
  const filekey = crypto.randomBytes(16).toString('hex');
  const encryptedBuf = encryptAes128Ecb(plainBuf, aesKeyBuf);
  const filesize = encryptedBuf.length;

  const uploadResp = await postIlink(
    creds,
    config,
    '/ilink/bot/getuploadurl',
    {
      filekey,
      media_type: mediaType,
      to_user_id: toUserId,
      rawsize,
      rawfilemd5,
      filesize,
      aeskey: aesKeyHex,
      no_need_thumb: true,
    },
    15000
  );

  const uploadUrl =
    uploadResp?.upload_full_url ||
    (uploadResp?.upload_param
      ? `${CDN_UPLOAD_BASE}?encrypted_query_param=${encodeURIComponent(uploadResp.upload_param)}&filekey=${encodeURIComponent(filekey)}`
      : '');
  if (!uploadUrl) {
    throw new Error(`getuploadurl missing upload_param: ${JSON.stringify(uploadResp)}`);
  }

  const cdnRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: encryptedBuf,
    signal: AbortSignal.timeout(60000),
  });
  if (!cdnRes.ok) {
    const errText = await cdnRes.text().catch(() => '');
    throw new Error(`CDN upload HTTP ${cdnRes.status}: ${errText.slice(0, 200)}`);
  }

  const downloadEncryptedQueryParam = cdnRes.headers.get('x-encrypted-param') || '';
  if (!downloadEncryptedQueryParam) {
    throw new Error('CDN upload succeeded but missing x-encrypted-param header');
  }

  return {
    downloadEncryptedQueryParam,
    aesKeyBase64: Buffer.from(aesKeyHex, 'utf8').toString('base64'),
    rawSize: rawsize,
    cipherSize: filesize,
    fileName: path.basename(filePath),
  };
}

export async function sendImageMessage(creds, config, toUserId, contextToken, filePath) {
  const safePath = assertSafeOutboundPath(filePath, 'image');
  const uploaded = await uploadMediaToCdn(creds, config, toUserId, safePath, 1);
  const data = await postIlink(
    creds,
    config,
    '/ilink/bot/sendmessage',
    {
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: crypto.randomUUID(),
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [
          {
            type: 2,
            image_item: {
              media: {
                encrypt_query_param: uploaded.downloadEncryptedQueryParam,
                aes_key: uploaded.aesKeyBase64,
                encrypt_type: 1,
              },
              mid_size: uploaded.cipherSize,
            },
          },
        ],
      },
    },
    15000
  );

  if (
    (data?.ret !== undefined && data.ret !== 0) ||
    (data?.errcode !== undefined && data.errcode !== 0)
  ) {
    const code = data.ret ?? data.errcode;
    throw new DeliveryError(
      `iLink sendImage rejected (ret=${data.ret}, errcode=${data.errcode}, errmsg=${data.errmsg || ''})`,
      code
    );
  }
  return data;
}

export async function sendFileMessage(creds, config, toUserId, contextToken, filePath) {
  const safePath = assertSafeOutboundPath(filePath, 'file');
  const uploaded = await uploadMediaToCdn(creds, config, toUserId, safePath, 3);
  const data = await postIlink(
    creds,
    config,
    '/ilink/bot/sendmessage',
    {
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: crypto.randomUUID(),
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [
          {
            type: 4,
            file_item: {
              media: {
                encrypt_query_param: uploaded.downloadEncryptedQueryParam,
                aes_key: uploaded.aesKeyBase64,
                encrypt_type: 1,
              },
              file_name: uploaded.fileName,
              len: String(uploaded.rawSize),
            },
          },
        ],
      },
    },
    15000
  );

  if (
    (data?.ret !== undefined && data.ret !== 0) ||
    (data?.errcode !== undefined && data.errcode !== 0)
  ) {
    const code = data.ret ?? data.errcode;
    throw new DeliveryError(
      `iLink sendFile rejected (ret=${data.ret}, errcode=${data.errcode}, errmsg=${data.errmsg || ''})`,
      code
    );
  }
  return data;
}
