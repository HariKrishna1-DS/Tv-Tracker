@echo off
setlocal
cd /d "%~dp0"
call npm.cmd run build
if errorlevel 1 goto failed
node worker\launch.mjs
if not errorlevel 1 exit /b 0
:failed
echo Check the setup instructions in pilot\worker\README.md.
pause
exit /b 1
