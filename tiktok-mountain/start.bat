@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul || (echo צריך להתקין Node.js מהאתר https://nodejs.org ואז להפעיל שוב & pause & exit /b)
if not exist node_modules (echo מתקין בפעם הראשונה... & call npm install)
start "" http://localhost:8080
node server.js
pause
