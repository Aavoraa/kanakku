@echo off
rem Starts the Kannaku AI server (http://127.0.0.1:4000). Run at Windows logon by the
rem "Kannaku AI server" scheduled task through start-server-hidden.vbs, so no window shows.
rem Output goes to C:\KannakuData\logs\server.log.
cd /d "%~dp0.."
if not exist "C:\KannakuData\logs" mkdir "C:\KannakuData\logs"
echo. >> "C:\KannakuData\logs\server.log"
echo [%date% %time%] starting Kannaku AI >> "C:\KannakuData\logs\server.log"
call "C:\Program Files\nodejs\npm.cmd" --prefix server start >> "C:\KannakuData\logs\server.log" 2>&1
echo [%date% %time%] Kannaku AI stopped (exit code %errorlevel%) >> "C:\KannakuData\logs\server.log"
