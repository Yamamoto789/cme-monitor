# macOS 背景錄製器

錄製 Binance 公開現貨 BTCUSDT 和 ETHUSDT 的逐筆成交與每秒深度。程式在 `native/`，以 Rust 編寫，執行時不需要 Python。不需金鑰，沒有對外監聽埠。

## 使用

在 Finder 雙擊專案根目錄的「開始背景錄製」、「背景錄製狀態」、「匯出背景錄製」、「停止背景錄製」。找不到已建置的程式時，指令會先編譯，約需一至數分鐘。未下載過套件時需要網路。

也可在專案根目錄執行：

```sh
recorder/native/cargo.sh build --release --locked
recorder/native/target/release/cme-recorder start    # 安裝登入項目並啟動
recorder/native/target/release/cme-recorder status
recorder/native/target/release/cme-recorder export   # 最新一小時
recorder/native/target/release/cme-recorder export --from-utc 2026-12-28T13:00:00 --to-utc 2026-12-28T14:00:00
recorder/native/target/release/cme-recorder stop     # 停止並取消登入自啟，保留資料
```

時段含起點、不含終點。匯出檔在專案的「背景錄製匯出」資料夾。

## 從 Python 版換用

執行中的舊服務不會自動替換。先按「停止背景錄製」，再按「開始背景錄製」。之後更新程式也用同樣步驟，並先重新建置。既有錄製庫直接沿用，不需轉檔。

若要退回，先用「停止背景錄製」停止，再執行 `.venv/bin/python -IB recorder/manage.py start`。本資料夾的 `.py` 檔只為此保留，指令檔不再使用。

## 資料

位置是 `~/Library/Application Support/CME Monitor`。

- `recordings.sqlite3` 錄製庫，資料表與 Python 版相同。成交以 ID 去重，深度以毫秒去重。
- `status.json` 每秒更新的狀態。
- `runtime/` 執行中的程式副本，背景服務不讀取桌面。

不自動刪除舊資料。錄製庫達 1 GiB 或磁碟剩餘不足 5 GiB 時暫停連線，每 30 秒重查。

## 限制

- 只支援 macOS，登入且 Mac 醒著時才會錄製。
- 只錄現貨。匯出檔開頭為 `CME-Monitor/1`，行情庫只接受永續格式 `CME-Monitor/UM/1`，會指出這是現貨檔並拒絕匯入，不寫入資料。現貨與永續的同名商品不可混算，請勿改寫檔頭。現貨檔可供備份或自行分析，專案目前沒有現貨回放頁。
- 斷線後每個商品最多回補最近 1,000 筆成交。更長的缺口與深度無法回補。
- 連線會使用 macOS 的 HTTPS 代理設定。不支援只設 SOCKS 或自動代理（PAC），也不套用代理的略過清單。

## 測試

```sh
recorder/native/cargo.sh test --locked --offline
```

測試只用合成資料、暫存資料夾、假的 launchctl 和本機迴路連線，不接觸已安裝的服務與錄製庫。`native/tests/fixtures/python-golden.json` 是 Python 版對合成資料的計算結果，用來核對兩版一致。
