const WECHAT_SHORTCODE_EMOJI_MAP = {
  '[旺柴]': '🐶',
  '[狗头]': '🐶',
  '[捂脸]': '🤦',
  '[破涕为笑]': '😂',
  '[偷笑]': '🤭',
  '[奸笑]': '😏',
  '[坏笑]': '😏',
  '[微笑]': '🙂',
  '[呲牙]': '😁',
  '[大笑]': '😄',
  '[哈哈]': '😄',
  '[愉快]': '😊',
  '[憨笑]': '😅',
  '[苦笑]': '😅',
  '[尴尬]': '😅',
  '[流汗]': '😓',
  '[大哭]': '😭',
  '[流泪]': '😢',
  '[委屈]': '🥺',
  '[叹气]': '😮‍💨',
  '[发呆]': '😶',
  '[撇嘴]': '😒',
  '[白眼]': '🙄',
  '[翻白眼]': '🙄',
  '[晕]': '😵',
  '[惊讶]': '😲',
  '[惊恐]': '😱',
  '[疑问]': '🤔',
  '[思考]': '🤔',
  '[Emm]': '🤔',
  '[emm]': '🤔',
  '[得意]': '😎',
  '[酷]': '😎',
  '[害羞]': '😳',
  '[脸红]': '😳',
  '[调皮]': '😜',
  '[机智]': '😉',
  '[眨眼]': '😉',
  '[皱眉]': '😟',
  '[难过]': '😞',
  '[生气]': '😠',
  '[发怒]': '😡',
  '[抓狂]': '😫',
  '[裂开]': '🤯',
  '[无语]': '😑',
  '[睡]': '😴',
  '[困]': '😪',
  '[打哈欠]': '🥱',
  '[抱抱]': '🤗',
  '[拥抱]': '🤗',
  '[亲亲]': '😘',
  '[爱心]': '❤️',
  '[心碎]': '💔',
  '[比心]': '🫶',
  '[强]': '👍',
  '[赞]': '👍',
  '[666]': '👍',
  '[弱]': '👎',
  '[握手]': '🤝',
  '[胜利]': '✌️',
  '[耶]': '✌️',
  '[抱拳]': '🙏',
  '[合十]': '🙏',
  '[OK]': '👌',
  '[好的]': '👌',
  '[加油]': '💪',
  '[加油加油]': '💪',
  '[鼓掌]': '👏',
  '[玫瑰]': '🌹',
  '[庆祝]': '🎉',
  '[烟花]': '🎆',
  '[礼物]': '🎁',
  '[蛋糕]': '🎂',
  '[咖啡]': '☕',
  '[啤酒]': '🍺',
  '[干杯]': '🍻',
  '[太阳]': '☀️',
  '[月亮]': '🌙',
  '[星星]': '⭐',
  '[火]': '🔥',
  '[吃瓜]': '🍉',
  '[让我看看]': '👀',
  '[暗中观察]': '👀',
  '[社会社会]': '🫡',
  '[哇]': '🤩',
  '[嘿哈]': '😆',
};

/**
 * Convert WeChat-proprietary bracket shortcodes (e.g. [旺柴], [捂脸]) into
 * standard Unicode emojis because iLink Bot API renders bracket shortcodes as raw text.
 */
export function replaceWeChatShortcodes(text) {
  if (!text || typeof text !== 'string') return '';
  return text.replace(/\[[^\[\]\n]{1,12}\]/g, (token) => WECHAT_SHORTCODE_EMOJI_MAP[token] || token);
}

/**
 * Clean Markdown syntax into readable plain text paragraphs suitable for WeChat.
 */
export function cleanMarkdownForWeChat(text) {
  if (!text || typeof text !== 'string') return '';
  let out = text.replace(/\r\n/g, '\n');

  // Protect fenced code blocks from markdown/shortcode transforms
  const codeBlocks = [];
  out = out.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(code.trimEnd());
    return `@@CODEBLOCK_${idx}@@`;
  });
  out = out.replace(/```/g, '');

  // Convert markdown links [label](url) -> label (url) or url
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) =>
    label.trim() === url.trim() ? url.trim() : `${label.trim()} (${url.trim()})`
  );

  // Strip heading markers (# ## ### ...)
  out = out.replace(/^\s{0,3}#{1,6}\s+/gm, '');

  // Strip horizontal rules (---, ***, ___)
  out = out.replace(/^\s{0,3}([-*_])\1{2,}\s*$/gm, '');

  // Strip blockquote leading >
  out = out.replace(/^\s{0,3}>\s?/gm, '');

  // Convert simple markdown table separator rows and pipe borders
  out = out.replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm, '');
  out = out.replace(/^\s*\|(.+)\|\s*$/gm, (_, inner) =>
    inner
      .split('|')
      .map((cell) => cell.trim())
      .filter(Boolean)
      .join(' | ')
  );

  // Bold / italic / strikethrough / inline code
  out = out.replace(/\*\*([\s\S]+?)\*\*/g, '$1');
  out = out.replace(/__([\s\S]+?)__/g, '$1');
  out = out.replace(/~~([\s\S]+?)~~/g, '$1');
  out = out.replace(/`([^`\n]+)`/g, '$1');
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, '$1$2');

  // Normalize bullet lists (- or * at line start) to clean dot
  out = out.replace(/^(\s*)[-*]\s+/gm, '$1• ');

  // Convert WeChat bracket shortcodes to standard Unicode emojis
  out = replaceWeChatShortcodes(out);

  // Collapse 3+ consecutive newlines to 2
  out = out.replace(/\n{3,}/g, '\n\n');

  // Restore protected code blocks
  out = out.replace(/@@CODEBLOCK_(\d+)@@/g, (_, idxStr) => codeBlocks[Number(idxStr)] ?? '');

  return out.trim();
}

const SENTENCE_BREAK_RE = /[。！？.!?;；]/;

function findSplitPoint(slice, maxLen) {
  if (slice.length <= maxLen) return slice.length;
  const window = slice.slice(0, maxLen);

  // Prefer paragraph break
  const paraIdx = window.lastIndexOf('\n\n');
  if (paraIdx >= Math.floor(maxLen * 0.3)) {
    return paraIdx + 2;
  }

  // Next prefer single newline
  const lineIdx = window.lastIndexOf('\n');
  if (lineIdx >= Math.floor(maxLen * 0.3)) {
    return lineIdx + 1;
  }

  // Next prefer sentence-ending punctuation
  for (let i = window.length - 1; i >= Math.floor(maxLen * 0.3); i--) {
    if (SENTENCE_BREAK_RE.test(window[i])) {
      return i + 1;
    }
  }

  return maxLen;
}

/**
 * Split long text into chunks <= maxLen, preferring paragraph boundaries.
 */
export function splitMessageChunks(text, maxLen = 2000) {
  const clean = (text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const chunks = [];
  let remaining = clean;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    const splitAt = findSplitPoint(remaining, maxLen);
    const part = remaining.slice(0, splitAt).trim();
    if (part) chunks.push(part);
    remaining = remaining.slice(splitAt).trimStart();
  }
  return chunks;
}

/**
 * Align WeChat bubble segmentation with OpenMausBot's native message boundaries:
 * 1 OpenMausBot message = 1 WeChat bubble, only chunking when exceeding `maxLen`.
 */
export function splitIntoWeChatBubbles(rawText, maxLen = 2000) {
  if (!rawText || typeof rawText !== 'string') return [];
  const cleaned = cleanMarkdownForWeChat(rawText);
  if (!cleaned) return [];
  return splitMessageChunks(cleaned, maxLen);
}

const DOC_PLACEHOLDER_RE = /^(?:路径|绝对路径|文件路径|图片路径|path|<path>|<file>|<image>)$/i;

/**
 * Extract [发送图片: <path>] and [发送文件: <path>] tags from Boss replies.
 */
export function extractReplyAttachments(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { textWithoutTags: '', attachments: [] };
  }
  const attachments = [];
  const textWithoutTags = rawText
    .replace(/\[\s*(发送图片|发送文件)\s*[:：]\s*([^\]]+?)\s*\]/g, (full, label, rawPath) => {
      let cleaned = rawPath.trim();
      if (
        (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
        (cleaned.startsWith("'") && cleaned.endsWith("'"))
      ) {
        cleaned = cleaned.slice(1, -1).trim();
      }
      if (!cleaned || DOC_PLACEHOLDER_RE.test(cleaned)) {
        return full;
      }
      attachments.push({
        kind: label === '发送图片' ? 'image' : 'file',
        filePath: cleaned,
      });
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { textWithoutTags, attachments };
}

/**
 * Pack an array of bubbles so its length does not exceed `maxBubbles` when possible,
 * greedily merging consecutive bubbles up to `maxLen` characters.
 */
export function packBubblesToLimit(bubbles, maxBubbles = 6, maxLen = 1900) {
  if (!Array.isArray(bubbles) || bubbles.length === 0) return [];
  const cap = Math.max(1, maxBubbles);
  if (bubbles.length <= cap) return bubbles;

  // Compute minimum target chunk size so total bubbles tends toward <= cap
  const totalChars = bubbles.reduce((sum, b) => sum + b.length, 0);
  const targetLen = Math.min(maxLen, Math.max(400, Math.ceil(totalChars / cap) + 80));

  const packed = [];
  let current = '';
  for (let i = 0; i < bubbles.length; i++) {
    const b = bubbles[i];
    if (!current) {
      current = b;
      continue;
    }
    const combined = `${current}\n\n${b}`;
    const remainingCount = bubbles.length - i;
    const mustPackTight = packed.length + 1 + remainingCount > cap;
    const limit = mustPackTight ? maxLen : targetLen;

    if (combined.length <= limit) {
      current = combined;
    } else {
      packed.push(current);
      current = b;
    }
  }
  if (current) packed.push(current);
  return packed;
}
