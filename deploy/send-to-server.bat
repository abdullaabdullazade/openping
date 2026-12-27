@echo off
rem Sends OpenPing to a Linux server and starts it there. Run it again to install a newer version.
setlocal EnableExtensions DisableDelayedExpansion
title OpenPing - send to server
rem pushd also works in a shared folder, where cd does not.
pushd "%~dp0"

echo.
echo   OpenPing - send to server
echo   -----------------------
echo.

where ssh >nul 2>nul || goto nossh
where scp >nul 2>nul || goto nossh
if not exist "openping.tar.gz" goto nofile

rem The answers of the last time are offered again. Passwords are never saved.
rem A CD cannot be written to, so they are kept in the user's own folder.
set "SAVED=%LOCALAPPDATA%\OpenPing"
set "SERVER="
set "LOGIN=root"
set "SSHPORT=22"
set "SITE="
set "PORT=443"
if exist "%SAVED%\server.txt" for /f "usebackq tokens=1,* delims==" %%a in ("%SAVED%\server.txt") do (
  if "%%a"=="SERVER" set "SERVER=%%b"
  if "%%a"=="LOGIN" set "LOGIN=%%b"
  if "%%a"=="SSHPORT" set "SSHPORT=%%b"
  if "%%a"=="SITE" set "SITE=%%b"
  if "%%a"=="PORT" set "PORT=%%b"
)

echo   Press Enter to keep the value in brackets.
echo.
set /p "SERVER=  Address of the server [%SERVER%]: "
if not defined SERVER goto noserver
set /p "LOGIN=  User name on the server [%LOGIN%]: "
set /p "SSHPORT=  SSH port [%SSHPORT%]: "
if not defined SITE set "SITE=%SERVER%"
echo.
echo   Name that people type in the browser, for example openping.example.local
set /p "SITE=  Name or address of the site [%SITE%]: "
set /p "PORT=  Port of the site [%PORT%]: "

if not exist "%SAVED%" mkdir "%SAVED%"
> "%SAVED%\server.txt" echo SERVER=%SERVER%
>>"%SAVED%\server.txt" echo LOGIN=%LOGIN%
>>"%SAVED%\server.txt" echo SSHPORT=%SSHPORT%
>>"%SAVED%\server.txt" echo SITE=%SITE%
>>"%SAVED%\server.txt" echo PORT=%PORT%
set "OPEN=https://%SITE%"
if not "%PORT%"=="443" set "OPEN=https://%SITE%:%PORT%"

echo.
echo   [1/2] Sending the files. The password of %LOGIN% is asked now.
echo.
scp -P %SSHPORT% "openping.tar.gz" "%LOGIN%@%SERVER%:openping.tar.gz"
if errorlevel 1 goto nosend

echo.
echo   [2/2] Installing. The password is asked once more.
echo.
ssh -t -p %SSHPORT% "%LOGIN%@%SERVER%" "mkdir -p openping && tar -xzpf openping.tar.gz -C openping && rm -f openping.tar.gz && bash openping/manage.sh install %SITE% %PORT%"
if errorlevel 1 goto noinstall

echo.
echo   Done: %OPEN%
echo.
pause
exit /b 0

:nossh
echo   ssh and scp were not found. In Windows open Settings, Optional features,
echo   and add "OpenSSH Client". Then start this file again.
goto failed
:nofile
echo   openping.tar.gz is missing. Keep it in the same folder as this file.
goto failed
:noserver
echo   An address is needed.
goto failed
:nosend
echo   The files could not be sent. Check the address, the user name, the password
echo   and whether the server can be reached on port %SSHPORT%.
goto failed
:noinstall
echo   The installation did not finish. The reason is in the lines above.
echo   After solving it, start this file again; nothing is lost.
:failed
echo.
pause
exit /b 1
