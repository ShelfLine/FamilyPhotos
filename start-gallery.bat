@echo off
title Family Studio Server (http://localhost:3000)
echo Starting Family Studio on http://localhost:3000 ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0local-server.ps1" -OpenBrowser
pause
