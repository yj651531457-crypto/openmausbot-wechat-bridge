import fs from 'node:fs';
import { OUTBOX_DIR } from './config.js';
import { assertSafeOutboundPath } from './ilink.js';
import { enqueueOutboxMessage } from './storage.js';

function readStdinUtf8() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

async function main() {
  const args = process.argv.slice(2);
  let text = '';
  let source = 'cli';
  let useStdin = false;
  let textFile = '';
  const attachments = [];
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--stdin') {
      useStdin = true;
    } else if (a === '--file' && args[i + 1]) {
      textFile = args[++i];
    } else if (a === '--source' && args[i + 1]) {
      source = args[++i];
    } else if (a === '--image' && args[i + 1]) {
      const safePath = assertSafeOutboundPath(args[++i], 'image');
      attachments.push({ kind: 'image', filePath: safePath });
    } else if (a === '--send-file' && args[i + 1]) {
      const safePath = assertSafeOutboundPath(args[++i], 'file');
      attachments.push({ kind: 'file', filePath: safePath });
    } else {
      positional.push(a);
    }
  }

  if (useStdin) {
    text = await readStdinUtf8();
  } else if (textFile) {
    text = fs.readFileSync(textFile, 'utf8');
  } else {
    text = positional.join(' ');
  }

  const trimmed = text.trim();
  if (!trimmed && attachments.length === 0) {
    console.error(
      'Usage: node src/push.js ["消息内容"] [--stdin] [--file <txt>] [--image <imgPath>] [--send-file <filePath>]'
    );
    process.exit(1);
  }

  const { id } = enqueueOutboxMessage(OUTBOX_DIR, {
    text: trimmed,
    source,
    attachments,
  });
  console.log(`OK: queued WeChat push (${id}, attachments=${attachments.length})`);
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
