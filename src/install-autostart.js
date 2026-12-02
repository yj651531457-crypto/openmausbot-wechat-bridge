import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_ROOT } from './config.js';

const TASK_NAME = 'WeChatBossBridge';
const vbsPath = path.join(PROJECT_ROOT, 'run-hidden.vbs');
const xmlPath = path.join(os.tmpdir(), 'WeChatBossBridgeTask.xml');
const userId = `${process.env.USERDOMAIN || ''}\\${process.env.USERNAME || ''}`.replace(/^\\/, '');

const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      ${userId ? `<UserId>${userId}</UserId>` : ''}
    </LogonTrigger>
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>//nologo "${vbsPath}"</Arguments>
      <WorkingDirectory>${PROJECT_ROOT}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;

fs.writeFileSync(xmlPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]));

try {
  execFileSync('schtasks', ['/Create', '/TN', TASK_NAME, '/XML', xmlPath, '/F'], {
    stdio: 'inherit',
  });
  console.log(`已成功注册 Windows 开机自启任务: ${TASK_NAME}`);
  execFileSync('schtasks', ['/Run', '/TN', TASK_NAME], { stdio: 'inherit' });
  console.log('已启动后台桥接服务。');
} finally {
  if (fs.existsSync(xmlPath)) fs.unlinkSync(xmlPath);
}
