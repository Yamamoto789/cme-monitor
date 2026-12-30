#!/bin/zsh
set -eu
cd "${0:A:h}"
umask 077
depth-service/cargo.sh build --locked
print 'BTCUSDT 永續歷史服務  ·  保留最近 24 小時'
print '關閉瀏覽器後會繼續收集。按 Ctrl+C 停止收集並保留資料。'
depth-service/target/debug/btc-depth-history --db depth-service/btc-depth.sqlite --ui cme-monitor-demo/index.html &
collector=$!
trap 'kill -INT "$collector" 2>/dev/null || true; wait "$collector" 2>/dev/null || true' EXIT
trap 'exit 0' INT TERM HUP
for try in {1..35}; do
  sleep 0.15
  if ! kill -0 "$collector" 2>/dev/null; then
    print '服務未啟動。請確認本機 8787 埠是否已被使用。'
    exit 1
  fi
  if curl --silent --fail --max-time 1 --noproxy '*' http://127.0.0.1:8787/api/health >/dev/null; then
    open 'http://127.0.0.1:8787/'
    break
  fi
done
wait "$collector"
