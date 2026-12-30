#!/bin/sh
set -eu
cd "$(dirname "$0")"
recorder=recorder/native/target/release/cme-recorder
[ -x "$recorder" ] || recorder/native/cargo.sh build --release --locked
file=$("$recorder" export)
echo "已匯出最近一小時的現貨資料。請用相容的現貨版讀取，永續合約版不接受此檔案。"
echo "$file"
open -R "$file"
