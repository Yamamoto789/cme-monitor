#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ ! -f "CME Monitor.html" ]; then
  echo '請先依 README.md 產生本機回放檔。'
  exit 1
fi
open "CME Monitor.html"
