#!/bin/sh
set -eu
cd "$(dirname "$0")"
unset SSLKEYLOGFILE
printf '%s\n' 'CME Monitor • 本機唯讀行情' '直接按 Enter 使用 Rithmic Test。只有取得正式核准後才能選 Paper Trading。'
printf '環境 [1 測試 / 2 已核准的 Paper Trading]：'
read -r env
case "$env" in
  1|'') exec rust-gateway/target/release/cme-gateway live --login test ;;
  2) printf '官方指定的主機名稱：'; read -r host
     printf '核准的應用程式名稱：'; read -r app
     exec rust-gateway/target/release/cme-gateway live --login paper --host "$host" --app "$app" ;;
  *) echo '已取消'; exit 1 ;;
esac
