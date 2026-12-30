#!/bin/sh
# No external connection or login. Accept a path, Finder selection, or a synthetic example.
set -eu
cd "$(dirname "$0")"
gateway=rust-gateway/target/release/cme-gateway
if [ ! -x "$gateway" ] || [ ! -f .local-data/rithmic.html ]; then
  echo '請先執行 ./build-local.sh 建置行情閘道和介面。'
  exit 1
fi
file=${1:-}
if [ -z "$file" ]; then
  printf '1 選擇本機 .cmelog 檔案，2 使用 ES / NQ 合成範例 [2] '
  read -r choice
  case "$choice" in
    1) file=$(/usr/bin/osascript -e 'POSIX path of (choose file with prompt "選擇 CME Monitor 的 .cmelog 逐單錄製檔")') ;;
    2|'')
      mkdir -p .local-data
      file=.local-data/example-v1.cmelog
      if [ ! -f "$file" ]; then "$gateway" demo-tape --file "$file"; fi
      echo '合成範例只供測試。可在右側按「回到起點」再選擇慢速或單步。' ;;
    *) exit 1 ;;
  esac
fi
exec "$gateway" replay --file "$file"
