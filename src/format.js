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

  // Remove fenced code block markers while preserving code contents
  out = out.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_, code) => code.trimEnd());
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

const CODE_PLACEHOLDER_RE = /@@CODEBLOCK_(\d+)@@/;
const LIST_LINE_RE = /^\s*(?:•|-|\*|\d+[.、)])\s+/;

function isListBlockText(block) {
  const lines = block
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every((l) => LIST_LINE_RE.test(l));
}

function isLeadInText(block) {
  if (block.includes('\n') || block.length > 60) return false;
  return /[:：]$/.test(block.trim());
}

function hasBalancedPairs(str) {
  const pairs = [
    ['「', '」'],
    ['“', '”'],
    ['(', ')'],
    ['（', '）'],
  ];
  for (const [open, close] of pairs) {
    let depth = 0;
    for (const ch of str) {
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth < 0) return false;
      }
    }
    if (depth !== 0) return false;
  }
  const straightQuotes = (str.match(/"/g) || []).length;
  return straightQuotes % 2 === 0;
}

function splitTrailingSentence(prose) {
  if (!prose || prose.includes('\n')) return [prose];
  if (!hasBalancedPairs(prose)) return [prose];

  const questionMatch = prose.match(
    /^([\s\S]{18,}?[。！!.…])\s*([^。！!.？?\n]{2,45}[？?])$/
  );
  if (
    questionMatch &&
    hasBalancedPairs(questionMatch[1]) &&
    hasBalancedPairs(questionMatch[2])
  ) {
    return [questionMatch[1].trim(), questionMatch[2].trim()];
  }

  const transitionMatch = prose.match(
    /^([\s\S]{18,}?[。！!.…])\s*((?:不过|对了|顺便|顺带|另外|话说|总之|所以)[^。！!.？?\n]{3,45}[。！!？?]?)$/
  );
  if (
    transitionMatch &&
    hasBalancedPairs(transitionMatch[1]) &&
    hasBalancedPairs(transitionMatch[2])
  ) {
    return [transitionMatch[1].trim(), transitionMatch[2].trim()];
  }

  return [prose];
}

/**
 * Split a Boss reply into natural WeChat bubbles:
 * - Splits on blank lines without capping bubble count
 * - Keeps fenced code blocks and lists intact
 * - Merges short colon lead-in lines with the following list/code block
 * - Splits standalone trailing short questions or transitions in plain prose
 * - Enforces <= maxLen per bubble
 */
export function splitIntoWeChatBubbles(rawText, maxLen = 2000) {
  if (!rawText || typeof rawText !== 'string') return [];
  const normalized = rawText.replace(/\r\n/g, '\n');

  const codeBlocks = [];
  const withPlaceholders = normalized.replace(
    /```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g,
    (_, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(code.trimEnd());
      return `\n\n@@CODEBLOCK_${idx}@@\n\n`;
    }
  );

  const cleaned = cleanMarkdownForWeChat(withPlaceholders);
  if (!cleaned) return [];

  const rawBlocks = cleaned
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean)
    .map((text) => ({
      text,
      isCode: CODE_PLACEHOLDER_RE.test(text) && text === text.match(/@@CODEBLOCK_\d+@@/)?.[0],
      hasCode: CODE_PLACEHOLDER_RE.test(text),
      isList: isListBlockText(text),
    }));

  // Merge pass: lead-in + list/code, and consecutive list blocks
  const merged = [];
  for (let i = 0; i < rawBlocks.length; i++) {
    const cur = rawBlocks[i];
    const next = rawBlocks[i + 1];

    if (
      next &&
      isLeadInText(cur.text) &&
      (next.isList || next.hasCode) &&
      cur.text.length + 1 + next.text.length <= maxLen
    ) {
      merged.push({
        text: `${cur.text}\n${next.text}`,
        hasCode: cur.hasCode || next.hasCode,
        isList: next.isList,
      });
      i++;
      continue;
    }

    if (
      merged.length > 0 &&
      cur.isList &&
      merged[merged.length - 1].isList &&
      merged[merged.length - 1].text.length + 1 + cur.text.length <= maxLen
    ) {
      merged[merged.length - 1].text += `\n${cur.text}`;
      continue;
    }

    merged.push({
      text: cur.text,
      hasCode: cur.hasCode,
      isList: cur.isList,
    });
  }

  // Restore code blocks, split trailing prose questions/transitions, and enforce maxLen
  const bubbles = [];
  for (const item of merged) {
    let text = item.text.replace(/@@CODEBLOCK_(\d+)@@/g, (_, idxStr) => {
      return codeBlocks[Number(idxStr)] ?? '';
    });
    text = text.trim();
    if (!text) continue;

    const parts = !item.isList && !item.hasCode ? splitTrailingSentence(text) : [text];
    for (const part of parts) {
      for (const chunk of splitMessageChunks(part, maxLen)) {
        if (chunk) bubbles.push(chunk);
      }
    }
  }

  return bubbles;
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
