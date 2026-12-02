import { runBridge } from './bridge.js';
import { loadConfig } from './config.js';
import { performQrLogin } from './ilink.js';
import { createLogger, loadCredentials, writeSessionExpiredNotice } from './storage.js';

const args = new Set(process.argv.slice(2));
const loginOnly = args.has('--login');
const isDaemon = args.has('--daemon');

async function main() {
  const config = loadConfig();
  const logger = createLogger([config.ombBotApiKey]);

  if (loginOnly) {
    await performQrLogin(config, logger);
    return;
  }

  let creds = loadCredentials();
  if (!creds) {
    if (isDaemon) {
      const msg = '未找到微信登录凭证 (data/credentials.json)，后台模式无法交互扫码。请先运行 login.cmd 完成扫码登录。';
      logger.error(msg);
      writeSessionExpiredNotice(msg);
      return;
    }
    logger.info('未找到微信登录凭证，即将启动扫码登录...');
    creds = await performQrLogin(config, logger);
  }

  await runBridge(config, creds, logger, { isDaemon });
}

main().catch((err) => {
  console.error('FATAL:', err.message);
  process.exit(1);
});
