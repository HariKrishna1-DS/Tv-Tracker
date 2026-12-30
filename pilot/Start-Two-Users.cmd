@echo off
setlocal
cd /d "%~dp0"
call npm.cmd run build
if errorlevel 1 goto failed
node launch.cjs --two-users
if errorlevel 1 goto failed
exit /b 0
:failed
echo TV Tracker could not open both test users. See README.md in the pilot folder.
pause
exit /b 1
