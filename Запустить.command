#!/bin/zsh
set -e
cd "${0:A:h}"
if ! command -v node >/dev/null 2>&1; then
  echo 'Установите Node.js 24 LTS: https://nodejs.org/'
  read '?Нажмите Enter для выхода.'
  exit 1
fi
if [[ ! -d node_modules/ws ]]; then
  if command -v pnpm >/dev/null 2>&1; then
    pnpm install --prod --frozen-lockfile
  elif command -v npm >/dev/null 2>&1; then
    npm install --omit=dev --package-lock=false
  else
    echo 'Установите npm или pnpm, затем повторите запуск.'
    read '?Нажмите Enter для выхода.'
    exit 1
  fi
fi
echo 'Откройте http://127.0.0.1:3000. Для остановки нажмите Ctrl+C.'
exec node server.mjs
