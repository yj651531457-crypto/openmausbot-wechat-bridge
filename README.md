# OpenMausBot WeChat Bridge (微信 ClawBot ↔ OpenMausBot 桥接)

一个轻量级、本地运行的双向桥接服务，把**个人微信 ClawBot（腾讯 iLink Bot API）**连接到本机运行的 **[OpenMausBot](https://github.com/milind-soni/OpenMausBot)**，让你直接在个人微信单聊中遥控本机 AI 助手、收发图片/语音/文件，并接收主动通知。

## 核心特性

- **双向单聊 + 严格白名单隔离**：仅处理扫码绑定的本人微信账号（`from_user_id === ilink_user_id`）消息，不暴露任何公网或本地监听端口。
- **自然多气泡回复**：自动清理 Markdown 符号，按自然段落拆分回复为多条微信气泡（300–500ms 快速连发），同时保护列表、代码块和冒号引导句不被拆碎。
- **多媒体与语音支持**：
  - **收语音**：自动提取微信服务端自带语音转文字结果发给 Bot。
  - **收图 / 收文件**：自动从微信 CDN 下载并 AES-128-ECB 解密保存到本地 `data/media/`，将路径交给 Bot 读取处理。
  - **发图 / 发文件**：支持 Bot 回复中携带 `[发送图片: 路径]` / `[发送文件: 路径]`，或通过 `src/push.js --image` / `--send-file` 加密上传并发送到微信（内置敏感文件拦截）。
- **主动推送与 24 小时断连补发**：
  - 自动只读监听 OpenMausBot 本地 `messages.db` 中的主动通知（`mention`、`brief`、`notice`）及机器人故障告警（`incident`、`routine-failed`），不重复转发普通桌面对话（`done`）。
  - 提供 `src/push.js` CLI（可配合 [examples/wechat-push-SKILL.md](examples/wechat-push-SKILL.md) 教 Bot 主动发微信）。
  - 若超过 24 小时未在微信互动导致 `context_token` 过期（`ret=-2`），主动推送自动暂存队列，用户下次发任意消息时立即按序补发，并自动衔接回复上下文。
- **稳定与体验细节**：
  - 全程保持微信“对方正在输入…”（`getconfig` + 每 5 秒 `sendtyping` 保活）。
  - 连续发消息 1.5 秒防抖合并；慢任务 45 秒 / 120 秒温和进度提醒；桌面端需要确认授权（`needs_approval`）时立即微信提醒。
  - 收到 `ret=-14` / `errcode=-14` 会话过期时立即停止轮询、清理游标并弹出桌面提示重新扫码。

## 环境要求

- **Node.js >= 24**（使用原生 `fetch`、`node:crypto`、`node:sqlite` 与 `node:test`，唯一外部依赖为 `qrcode`）
- 本机运行的 **OpenMausBot**（已开启目标 Bot 的 Bot API）

## 快速开始

1. **安装依赖**
   ```bash
   npm install
   ```

2. **配置环境变量**
   ```bash
   copy .env.example .env
   ```
   编辑 `.env`，填入 `OMB_BOT_ID` 与 OpenMausBot 生成的 `OMB_BOT_API_KEY`（建议开启「以我的身份行动 / Acts as owner」以允许 Bot 读取本地图片与文件）。

3. **测试 OpenMausBot 接口连通性**
   ```bash
   npm run test:boss
   ```

4. **扫码登录微信 ClawBot**
   ```bash
   npm run login
   ```
   （Windows 可直接双击 `login.cmd`）扫描终端二维码或 `data/login-qr.png` 并确认登录，凭证将以受限权限保存在 `data/credentials.json`。

5. **启动桥接服务**
   - 前台运行：`npm start`（或双击 `start.cmd`）
   - Windows 后台开机自启（计划任务 `WeChatBossBridge`）：运行 `install-autostart.cmd`（卸载运行 `uninstall-autostart.cmd`）

## 微信快捷指令

- `/new` 或 `/reset`：开启全新对话上下文
- `/status`：查看桥接运行时长、OpenMausBot 在线状态、当前通道配额（X/10）、保活状态与待补发队列
- `/proactive`（`/proactive on` / `off` / `now`）：查看或控制 Boss 主动巡检与主动聊天模式
- `/clear`：清空待补发推送队列
- `/help`：查看快捷指令与支持的消息类型

## 主动巡检模式与外部投喂 (`v1.1.0`)

桥接内置外置主动调度器（`src/proactive.js`），在不修改 OpenMausBot 源码的前提下让 Bot 定时醒来“找事做”或自然搭话：

- **0 Token 本地门控**：默认安静时段 `01:00–09:30`、每天 `10:30` 左右发晨间简报、白天每 `30–90` 分钟随机巡检一次；刚聊过 `15` 分钟内不打断，连续 `2` 条主动消息未回自动静音；无事时返回 `[SILENT]` 静默结束。以上参数均可在 `.env` 中通过 `PROACTIVE_*` 调整。
- **外部情境投喂 (`context-feeds/`)**：在 Bot 工作区下创建 `context-feeds/` 目录并写入 `.md` / `.txt` / `.jsonl` 文件，每次主动唤醒时会自动读取最新片段作为上下文。

详细版本变更请见 [CHANGELOG.md](CHANGELOG.md)。

## 安全说明

- `.env`、`data/`、`*.log` 均已加入 `.gitignore`，切勿提交凭证或本地媒体缓存。
- 本程序**不开启任何入站 HTTP 监听端口**，仅主动访问本地 `127.0.0.1:8800` 与腾讯 `ilinkai.weixin.qq.com`。
- 反向发送图片/文件时默认拦截 `.env`、`credentials.json`、`bot-api.json`、私钥（`.key`/`.pem`/`.p12`/`.pfx`）及 `.ssh` 目录。

## License

[MIT](LICENSE)
