#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [ -x "./node_modules/.bin/electron" ]; then
  nohup "./node_modules/.bin/electron" . >/dev/null 2>&1 &
  echo "Focus-Line 已在后台启动（macOS 顶部菜单栏可查看图标）。"
else
  nohup npm start >/dev/null 2>&1 &
  echo "Focus-Line 已通过 npm start 在后台启动。"
fi
