@echo off
setlocal
cd /d "%~dp0"

if exist ".\node_modules\electron\dist\electron.exe" (
  start "" ".\node_modules\electron\dist\electron.exe" .
) else if exist ".\node_modules\.bin\electron.cmd" (
  start "" /min ".\node_modules\.bin\electron.cmd" .
) else (
  start "" /min npm.cmd start
)

endlocal
