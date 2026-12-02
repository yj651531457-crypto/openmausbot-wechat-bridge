@echo off
chcp 65001 >nul
setlocal
set "TASK_NAME=WeChatBossBridge"
schtasks /End /TN "%TASK_NAME%" 2>nul
schtasks /Delete /TN "%TASK_NAME%" /F
echo 已停止并移除 Windows 后台常驻任务: %TASK_NAME%
endlocal
