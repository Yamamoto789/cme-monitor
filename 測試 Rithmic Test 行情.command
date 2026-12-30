#!/bin/sh
set -eu
cd "$(dirname "$0")"
unset SSLKEYLOGFILE
printf '%s\n' '只測試 Rithmic Test 的 CME NQ、ES。買賣各選一個有掛量的價位，取樣 60 秒後自動斷線。' \
  '請在提示時輸入開發套件啟用信中的 User ID，再輸入測試密碼。兩者均不會回顯。' \
  '請勿使用 Paper Trading 帳密。按 Ctrl+C 取消。'
if [ ! -x rust-gateway/target/release/cme-gateway ]; then
  echo '找不到專案環境，請先按 README 初始化。'
  exit 1
fi
result=0
set --
if [ -t 0 ]; then
  printf '合約月份（例如 2027 年 3 月輸入 H7，留空為查詢近月）︰'
  read -r month
  if [ -n "$month" ]; then
    set -- --contract "$month"
  fi
fi
rust-gateway/target/release/cme-gateway probe --seconds 60 "$@" || result=$?
case "$result" in
  0) echo 'NQ 和 ES 均收到成交與報價更新。逐單 ID 請另看各合約的 mbo_id_observed。' ;;
  3) echo '取樣不足。請核對交易時段、訂閱回應和測試環境權限。' ;;
  *) echo '檢查未完成。程式不會自動重試或切換至 Paper Trading。' ;;
esac
if [ -t 0 ]; then
  printf '按 Enter 結束。'
  read -r unused || true
fi
exit "$result"
