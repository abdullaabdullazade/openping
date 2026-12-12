@echo off
rem Restart the local OpenPing API server (port 4200) with the latest release build.
rem Double-click it, or run it from a terminal. It starts the server from the
rem server folder so server\.env is loaded, and logs to server.log.
cd /d "%~dp0..\server"
powershell -NoProfile -Command "Get-Process openping-server -ErrorAction SilentlyContinue | Stop-Process -Force"
timeout /t 1 /nobreak >nul
powershell -NoProfile -Command "Start-Process -FilePath '%cd%\target\release\openping-server.exe' -WorkingDirectory '%cd%' -WindowStyle Hidden -RedirectStandardOutput '%~dp0..\server.log' -RedirectStandardError '%~dp0..\server-err.log'"
timeout /t 4 /nobreak >nul
powershell -NoProfile -Command "try { (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:4200/api/health -TimeoutSec 5).Content | Out-Null; Write-Host 'OpenPing server is running on :4200' -ForegroundColor Green } catch { Write-Host 'Server did not start - see server-err.log' -ForegroundColor Red }"
pause
