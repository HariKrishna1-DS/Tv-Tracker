@echo off
setlocal
cd /d "%~dp0"
call npm.cmd run build
if errorlevel 1 goto failed
node launch.cjs
if errorlevel 1 goto failed
exit /b 0
:failed
echo Sample failed to start. See pilot\README.md for requirements.
pause
exit /b 1
