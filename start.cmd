@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting WeChat ClawBot ^<--^> Boss Bot Bridge...
node src/index.js
pause
