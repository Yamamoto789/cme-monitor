# BTCUSDT USDⓈ-M 永續合約深度紀錄

這個 Rust 服務在本機收集 Binance 公開的 BTCUSDT 永續合約 L2 委託簿，每秒最多存一筆快照。歷史從首次成功同步開始，最多保留最近 24 小時。停機或失去同步時會留下時間缺口，不回填、不插值。資料只表示各價位的聚合掛單量，無法辨識單筆委託。

## 啟動與停止

從專案根目錄執行下列命令。需要 Rust 穩定版工具鏈和可編譯 SQLite 的 C 編譯器。腳本會優先選用專案已備妥的 Rust 工具鏈，否則使用系統的 Cargo。首次建置可能需要下載相依套件。

```sh
npm ci
npm run build:demo
depth-service/cargo.sh run --locked --release
```

開啟 [本機監看頁](http://127.0.0.1:8787/)，以 Ctrl+C 停止。服務只綁定 IPv4 回送位址。它在啟動時讀取單一 HTML，僅在回應中加入 `<meta name="depth-history" content="v1">` 和 CSP 的 `connect-src 'self'` 權限。原始 UI 檔案維持不變，修改後需要重新啟動才能載入。

```sh
depth-service/cargo.sh run --locked --release -- \
  --db btc-depth.sqlite --ui ../dist/index.html --port 8787 --offline
```

以上列出三項預設值並啟用離線模式。腳本將工作目錄切到 `depth-service/`，相對路徑從該處起算。請使用已存在的資料夾，並將 SQLite 資料庫和同名的 `-wal`、`-shm` 檔留在本機。

- 程式參數 `--offline` 關閉 Rust 收集器，仍會開啟或建立資料庫、清除過期資料並提供查詢。瀏覽器頁面本身仍可能連線至外部行情來源。
- Cargo 的 `--offline` 放在分隔符 `--` 之前，只限制建置時取用相依套件。
- 服務不需要交易所金鑰，沒有下單功能。只應載入可信的 UI 檔。

## 同步與保留

1. 先接收 `btcusdt@depth@100ms`，在請求 `/fapi/v1/depth?symbol=BTCUSDT&limit=1000` 時暫存事件，最多 4,096 筆。
2. 略過 `u < lastUpdateId` 的舊事件。首筆須涵蓋快照序號（`U <= lastUpdateId <= u`）或以 `pu == lastUpdateId` 直接銜接。後續更新須滿足 `pu == 上筆 u`。重複及落後的事件不再套用。數量為絕對值，零代表移除。
3. 依交易所事件時間 `E` 取每秒首筆成功同步的更新。序號中斷、委託簿交叉、事件與本機時鐘相差超過 15 秒，或同步後 5 秒內無有效更新時，丟棄該次連線的委託簿。等待 5 秒後重新連線並取得新快照。
4. SQLite 以秒為主鍵，重啟或重連不會覆寫該秒的第一筆。啟動、寫入及每分鐘均清除超過 24 小時的資料。查詢也會即時套用時間下限。SQLite 會重用空出的頁面，資料庫檔案不一定立即縮小。

## HTTP 介面

`GET /api/health` 回傳 JSON，包含 `symbol`、`market`、`status`、`rows`、`first_ms`、`last_ms`。狀態可能為 `connecting`、`live`、`reconnecting` 或 `offline`。無歷史時兩個時間均為 `null`。可用 `last_ms` 判斷最新資料的時間。

`GET /api/depth?from=<ms>&to=<ms>` 接受 Unix 毫秒整數，回傳範圍為 `[from, to)`，單次最多一小時。負起點、空區間、反向或超長區間回傳 HTTP 400。成功時回傳 `application/octet-stream`，依時間遞增，沒有檔頭。無資料時為空回應。每筆 1,032 位元組，全部採小端序。

| 位元組偏移 | 型別 | 內容 |
| --- | --- | --- |
| 0 | f64 | 交易所事件時間，Unix 毫秒 |
| 8 | f64 | 最佳買價，USDT |
| 16 | f64 | 最佳賣價，USDT |
| 24 | i32 | 最低價帶起點 `lo = floor((bid + ask) / 2) - 125` |
| 28 | 251 × f32 | 每個 1 USDT 價帶的買賣掛單量合計，單位 BTC |

索引 `i` 從 0 到 250，對應 `[lo+i, lo+i+1)`。只有整個價帶落在本次 REST 快照最低買價到最高賣價的已知範圍內，才能確認掛單量。已知無單為 `0`，範圍外或部分覆蓋為 `NaN`。價格移動時，可用的價帶數量可能改變。缺少整筆時間樣本時，回應中直接跳過該秒。

## 本機驗證

相依套件已快取時可執行下列測試。測試使用合成行情和暫存資料庫，不需連線交易所。

```sh
depth-service/cargo.sh test --offline
depth-service/cargo.sh fmt --check
depth-service/cargo.sh clippy --offline --all-targets -- -D warnings
```
