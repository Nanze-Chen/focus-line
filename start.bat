@echo off
setlocal
cd /d "%~dp0"

if exist ".\node_modules\.bin\electron.cmd" (
  call ".\node_modules\.bin\electron.cmd" .
) else (
  call npm.cmd start
)

endlocal
