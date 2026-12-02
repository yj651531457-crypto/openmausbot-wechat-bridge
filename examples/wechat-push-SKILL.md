---
name: wechat-push
description: Send proactive messages, images, and files to the owner's personal WeChat via the local WeChat ClawBot bridge.
---

# WeChat Push

Use this skill when you need to proactively send a message, image, or file to the user on personal WeChat, or when replying to the user from WeChat with an image or file attachment.

## 1. Sending Images or Files Directly in a Reply

When the user chats with you from WeChat and asks you to send a screenshot, image, or file, include these tags on their own lines in your reply (the bridge strips the tags and uploads the files directly to WeChat):

```text
[发送图片: C:\path\to\screenshot.png]
[发送文件: C:\path\to\report.pdf]
```

## 2. Proactive Push via CLI (`push.js`)

Pipe UTF-8 text into `src/push.js --stdin`:

```powershell
@'
你的消息内容（支持分段，桥接会自动拆成多条微信气泡）
'@ | node <path-to-bridge>\src\push.js --stdin
```

You can also attach images (`--image`) or files (`--send-file`):

```powershell
node <path-to-bridge>\src\push.js "这是你要的截图" --image "C:\path\to\pic.png"
node <path-to-bridge>\src\push.js "整理好的文档发你" --send-file "C:\path\to\doc.pdf"
```

## Important Rules

- **Avoid duplicates**: When you use OpenMausBot's `mcp__agents__message_person` (or trigger a `brief` / `incident` / `notice`), the bridge **already forwards it to WeChat automatically**. Do NOT call `push.js` for the exact same message.
- **Security**: Never attempt to send `.env`, `credentials.json`, `bot-api.json`, or private key files (the bridge blocks them automatically).
- **Keep it natural**: Write like normal WeChat chat (short paragraphs separated by blank lines; avoid heavy Markdown).
- **24h token fallback**: If the user hasn't messaged the WeChat bot in >24 hours, the bridge automatically queues the message/attachments and delivers them as soon as they send any message.
