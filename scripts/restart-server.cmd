@echo off
rem Double-click to restart Kannaku AI safely (the database is closed cleanly first). See restart-server.ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart-server.ps1"
pause
