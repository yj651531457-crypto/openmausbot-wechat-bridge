import { loadConfig } from './config.js';

const config = loadConfig();
const endpoint = `${config.ombBaseUrl}/hooks/api/bots/${encodeURIComponent(config.ombBotId)}/messages`;

async function sendAndPoll(message, threadId) {
  const payload = {
    message,
    wait: config.ombWaitSeconds,
    ...(threadId ? { thread: threadId } : {}),
  };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.ombBotApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json();
  console.log(`POST status=${res.status}, keys=${Object.keys(data).join(',')}`);
  if (res.status === 200) {
    return data;
  }
  if (res.status === 202 && data.thread) {
    const start = Date.now();
    while (Date.now() - start < config.ombMaxWaitMs) {
      await new Promise((r) => setTimeout(r, config.ombPollIntervalMs));
      const pollRes = await fetch(`${endpoint}?thread=${encodeURIComponent(data.thread)}`, {
        headers: { Authorization: `Bearer ${config.ombBotApiKey}` },
      });
      const pollData = await pollRes.json();
      console.log(`GET poll status=${pollRes.status}, keys=${Object.keys(pollData).join(',')}`);
      if (pollRes.status === 200 && typeof pollData.reply === 'string') {
        return pollData;
      }
    }
    throw new Error('Timed out polling Boss API');
  }
  throw new Error(`Unexpected response ${res.status}: ${JSON.stringify(data)}`);
}

async function main() {
  console.log('Testing Boss API Turn 1...');
  const t1 = await sendAndPoll('你好，这是一条本地桥接连通性测试，请只回复「收到测试1」即可。');
  console.log('Turn 1 thread:', t1.thread);
  console.log('Turn 1 reply:', t1.reply);

  console.log('\nTesting Boss API Turn 2 (multi-turn context)...');
  const t2 = await sendAndPoll('请确认多轮上下文连通，只回复「收到测试2」即可。', t1.thread);
  console.log('Turn 2 thread:', t2.thread);
  console.log('Turn 2 reply:', t2.reply);

  if (t1.thread && t2.thread === t1.thread) {
    console.log('\nSUCCESS: Boss API connected and multi-turn thread verified!');
  } else {
    throw new Error('Thread ID mismatch across turns');
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err.message);
  process.exit(1);
});
