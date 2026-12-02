@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting WeChat ClawBot QR Login...
node src/index.js --login
pause
