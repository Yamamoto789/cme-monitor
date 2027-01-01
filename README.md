# CME Monitor

[訂單流 Live Demo](https://yamamoto789.github.io/cme-monitor/) · [ES／NQ 逐單回放](https://yamamoto789.github.io/cme-monitor/pulse/) · [ATAS X 橋接說明](atas-mbo-bridge/README.md)

CME Monitor 是唯讀的訂單流分析工具。縮小主圖看 K 線，放大查看 Footprint。搭配成交量分佈（VRVP、FRVP）、CVD、掛單熱圖與 Smart DOM，可觀察關鍵價位附近的成交與流動性變化。

本專案自有程式碼與文件採用 **[MIT 授權](LICENSE)**，包含 Rust 訂單簿、行情閘道、ATAS X 橋接、辨識演算法與前端。可商用、修改及閉源散布，請保留著作權與授權聲明。行情資料、第三方 SDK 和平台程式庫不在授權範圍內。

[完整操作手冊](GUIDE.md) · [分檔與跨檔回放](rust-gateway/TAPE.md) · [效能與資料缺口驗證](replay/desk-validation.md) · [MBP 與 MBO 辨識比較](replay/mbp-mbo-report.md) · [Rithmic 直連](CME-RT-MBO-access.md) · [橋接欄位檢查](atas-mbo-probe/README.md)

## 選擇行情來源

| 入口 | 資料與限制 |
| --- | --- |
| [網頁 Demo](https://yamamoto789.github.io/cme-monitor/) | Binance USDⓈ-M 永續合約的公開成交與按價位彙總的深度（MBP）。無法直接得知單筆委託 ID 或排隊順位。 |
| [ES／NQ 回放](https://yamamoto789.github.io/cme-monitor/pulse/) | 合成的逐筆委託（MBO）範例，可逐步查看委託簿變化。網頁不提供 CME 即時行情。 |
| ATAS X 橋接 | 讀取同一張圖的按價深度、逐筆委託、成交及 ATAS 原生分類。NQ 已實測來源微秒與同圖深度核對。 |
| Rithmic R \| Protocol API 直連 | 可獨立於 ATAS X 執行。Rust 版已做離線與本機回環測試。先前連上 Test 的是 Python 版。Paper Trading 正式直連尚待核准及驗證。 |

冰山、掃單和停損連鎖是依可觀察資料辨識的候選事件。MBP 以成交和價位變化推估，MBO 可加入委託 ID 與順位。與 ATAS 分類的配對率衡量兩者的一致程度，無法證明交易者意圖。

## 即時聯合識別

Binance 永續合約在「訂單流」面板查看。本機 ATAS X 橋接與 Rithmic 直連使用同一套判讀規則。連續收到有效的雙邊深度與成交後，先累積至少 8 秒的基準。主圖虛線表示「形成中」，實線表示「條件成立」。點選標記可查看價位、方向、成交量、深度變化與判讀時間（UTC）。失效時移除主圖標記，面板保留近一分鐘內最近六筆，可依情境篩選。

| 情境 | 如何判讀 |
| --- | --- |
| 有效突破 | 主動成交穿越關鍵位，伴隨掛量消耗或同向掃單。價格連續留在外側至少 3 秒、推進至少 3 跳，近期 Delta 也須同向。 |
| 假突破 | 刺穿後出現承接，10 秒內收回。觀察收回後是否持續留在內側，且反向成交佔優。 |
| 支撐守住／遇阻回落 | 關鍵位附近大量成交後補單，或出現冰山線索。價格未穿越兩跳，隨後在反向成交推動下離開。 |
| 趨勢延續 | 8 秒內持續推進，四段中至少三段 Delta 同向，順勢掛量增加、對側掛量扣除成交後減少，隨後再推進。 |
| 潛在反轉 | 價格創新高或新低，但 CVD 背離且推動量衰退。反向成交須把價格帶回前一極值內側。 |
| 流動性真空 | 多檔深度同步大減，同價成交只能解釋少部分減量。中間價加速、成交價跟進，深度尚未補回。 |
| 掃流動性後反轉 | 符合假突破條件，另有停損連鎖線索或短時間連掃至少四檔。僅憑成交無法確認委託人使用了停損單。 |

關鍵位可來自水平線、近期高低點，Binance 也會參照自訂價位及上一根已完成的 15 分鐘 K 線。突破與承接的基本量門檻取近期每秒均量的三倍與固定下限中較大者。ES／NQ 下限為 20 口，BTC 為 0.2 BTC。這些是初始參數，尚未按商品與時段校準。

只採用當下已收到的資料，時間以頁面判讀時刻為準。回看、測試行情、深度過期或成交序號中斷時暫停判讀，重新同步後再累積基準。這項功能在記憶體內運作，無須錄製、回放或定期上傳。「條件成立」只表示當時符合規則，不能當作未來漲跌機率。

### 即時訊號的前瞻驗證

在「即時聯合識別」展開「前瞻驗證」，可同時比較 **10 秒、30 秒、1 分鐘、5 分鐘**。點選其中一列，查看該期限的同向、反向、持平、排除筆數，以及平均最大順向與逆向幅度。上方的情境選單可篩選七種訊號，面板內也能單看多方或空方。切換顯示範圍不會中斷其他訊號的統計。

主圖標籤顯示方向、情境、狀態和參考價，引導線指向對應的時間與價位。點選標籤可核對參考價和當時成交價。趨勢延續標示回撤失效位，潛在反轉標示極值。主圖最多同時顯示三個標記，無法排入的訊號仍可在右側查看。「全部情境」下列出七種情境各自的同向筆數與已驗筆數，少於 30 筆時以黃色標示同向率。

每個訊號只在首次「條件成立」時開始一次觀察，以當時最後成交價為基準。形成中的訊號不計入。即使之後失效或離開主圖，仍追蹤到各自的期限。時間以頁面收到資料的時刻為準。到期時取當下已收到的最後成交價，不以到期後的第一筆成交回填。

- **同向率** ＝ 同向筆數 ÷（同向 ＋ 反向 ＋ 持平）。沒有已驗樣本時顯示「—」。待驗與排除筆數不進入分母。
- **平均跳數** 取各筆到期變動的平均，多方上漲、空方下跌為正。最大順向幅度（MFE）和最大逆向幅度（MAE）則先找每筆觀察期間最有利與最不利的成交價，再分別平均，兩者都以非負跳數表示。
- **行情中斷** 時保留已驗結果，排除還在觀察的期限。例如第 15 秒斷線，已結算的 10 秒結果保留，另外三個期限排除。到期前至少 3 秒沒有新成交、時間倒退或超過同時追蹤的 512 筆上限，也會排除無法驗證的樣本。
- **資料範圍** 限本次頁面與商品。僅在記憶體保留統計及未到期觀察所需的基準、極值等狀態，不另存逐筆行情。切換商品、換約、重新載入或按「歸零」再按「確認全清」會清除全部情境與方向的統計。

同一波行情可能觸發多種訊號，樣本不一定獨立。少於 30 筆時面板會提示樣本偏少。這項統計只衡量成交價後續變動，未納入買賣價差、滑價、手續費或實際成交能力。

#### 基準組對照

在「前瞻驗證」選擇期限，展開「基準組對照」。三組共用同一商品、成交串流、到期計算和中斷排除規則。每段行情都從第一筆有效成交起累積 60 秒，收到滿 60 秒後的新成交及有效雙邊深度才開始比較。因此這裡的聯合識別樣本數可能少於上方的完整統計。

| 組別 | 取樣規則 |
| --- | --- |
| 聯合識別 | 只計共同比較期間內首次成立的訊號。可在上方選定一種情境。 |
| 隨機時點 | 每個 10 秒區間預先隨機選一次時點，多空方向各有一半機率。取到達該時點後首次有效深度更新時已知的最後成交價。 |
| 價格突破 | 只看最新成交價是否向上或向下突破前 60 個完整秒的高低點至少 2 跳。同方向冷卻 15 秒，持續站在區間外不重複觸發。沒有成交量、Delta 或掛量門檻。 |

差值用聯合識別減去各基準組，分別顯示同向率差距（百分點）與平均跳數差距。例如 55% 與 50% 相差 5 個百分點。任一方沒有已驗樣本就不顯示差值。方向篩選同時套用三組，情境只篩選聯合識別。三組各自觸發，時間、筆數和多空比例未必一致。若想排除多空比例的影響，可分別查看多方與空方。差值只描述這段行情，不能單憑它判定訂單流條件的因果效果。

基準組不會新增主圖標記、錄製檔或持久化統計。斷線後保留已完成的觀察，排除未完成的期限並重新累積 60 秒。歸零、換約或重新載入時三組一起清空。

## 快速建置

在倉庫根目錄執行。前端使用 Node.js 和 npm，以下步驟無須行情帳號或 Rithmic SDK。

```sh
npm ci
npm run build:demo
npm run test:demo
```

以瀏覽器開啟產生的 `dist/index.html`。開啟後會向 Binance 請求公開資料，能否載入取決於網路與所在地的服務可用性。建置不會部署網站。要製作本機 ES 歷史回放，可在有權使用 Databento 公開樣本的環境執行 `python3 replay/build.py --fetch`，由本機下載、核對摘要並產生 `CME Monitor.html`。

### 離線驗證

完成前端建置後可執行下列合成測試。Rust 訂單簿核心另需 Rust 穩定版與 Cargo，初次建置可能需要下載相依套件。

```sh
node test-feed-contract.cjs
node replay/atas-dom-test.cjs
node replay/atas-live-check-test.cjs
node replay/mbp-nq-test.cjs
node replay/mbp-signals-test.cjs
node replay/mbp-mbo-compare-test.cjs
node replay/depth-window-test.cjs
node replay/price-axis-synthetic-test.cjs
rust-core/cargo.sh test --locked
```

## 本機 CME 行情

ATAS X 橋接與 Rithmic API 直連共用 Rust 閘道和本機介面。每次啟動使用一個來源，斷線時不自動切換。兩者都沒有下單功能，也不會把私人行情傳到公開 Demo。

### 建置 Rust 閘道

目前兩種模式編譯在同一個執行檔內。即使只執行橋接，**編譯時仍需自行取得 R | Protocol API 0.91.0.0 開發套件**。請將官方 ZIP 保存在倉庫之外。下列步驟適用於 macOS，需先完成前端建置並安裝 Rust、Python 3.13 和 Xcode Command Line Tools。將範例路徑換成自己的檔案位置。

```sh
sh setup.sh
.venv/bin/python -m pip install grpcio-tools
.venv/bin/python prepare_rithmic_sdk.py /path/to/RProtocolAPI.zip
node pack-ui.mjs
rust-gateway/cargo.sh build --release --locked
rust-gateway/cargo.sh test --locked
```

初始化腳本會在本機虛擬環境下載 Python 相依套件與測試用的 async-rithmic wheel。準備程式會核對官方 ZIP 摘要並在本機產生描述檔。不同版本的 SDK 需先核對相容性。請勿提交 SDK、產生的協定檔、連線憑證或錄製檔。

**本機編譯負載**　本倉庫 Cargo 預設最多兩個並行工作。macOS 上由四個 crate 的 `cargo.sh` 啟動 build、check、clippy、test、bench 或 doc 時，若偵測到 ATAS 橋接的 Unix socket，預設改為單工作並以 `nice -n 10` 執行。明確指定的 `-j`、`CARGO_BUILD_JOBS` 優先。其他專案、已在執行的程序和行情執行檔不受影響。

### ATAS X 橋接

1. 依[橋接文件](atas-mbo-bridge/README.md)使用 .NET 10 和已安裝的 ATAS X 程式庫建置指標。
2. 在已有 MBO 權限的圖表加入「CME Monitor - MBO 2」。若已有相容指標，可繼續使用。重載指標可能清除圖表上的即時累積值。
3. 雙擊「開啟 ATAS X 行情.command」。預設合約為 NQH7，換月需手動指定與圖表一致的月份，例如 `./開啟\ ATAS\ X\ 行情.command M7 NQ`。

橋接沿用 ATAS X 工作階段，不需再次登入 Rithmic，預設不錄製，也不回補斷線行情。已有 NQ 深度 MCP 的使用者可選擇[共用深度快照](atas-mbo-bridge/README.md#共用-nq-深度與按需開啟熱圖)，沿用其本機一秒取樣。長時間三路比對預設由 Node 執行，無需開啟 Chrome，詳見[連續觀察](atas-mbo-bridge/README.md#連續觀察一個時段)。

新版閘道相容 CME2 與 CME3。先更新閘道，再更新指標。CME3 顯示「MBP 深度＋MBO 逐筆」，取同圖買賣各最多 200 檔。逐筆方向或合計口數與按價深度不符時，保留按價掛量並隱藏該價位的筆數與順位。「逐單量吻合」是當下可核對的價位數，與事件識別精確率分開計算。詳見[委託簿核對規則](atas-mbo-bridge/README.md#如何核對委託簿)。

**檢查 NQ 的三路辨識**　從右側「即時比對」選 MBP 對 ATAS 或本機 MBO。分筆掃單、價量完全吻合及補量冰山都有同時段對照。上方行情列分別顯示逐單來源、深度回呼與快照的資料年齡。任一路過期時暫停計分，短暫延遲可在確認連續後保留暖機基準。沒有參照時顯示「—」。詳見[比對與恢復規則](atas-mbo-bridge/README.md#即時比對)。

### Rithmic API 直連

雙擊「開啟 Rithmic 行情.command」，按 Enter 選擇 Rithmic Test，依提示輸入合約月份與開發帳密。只想檢查連線時，可執行「測試 Rithmic Test 行情.command」取樣 60 秒。Test 和正式即時行情分開驗證。

只有完成 Conformance 審查、取得正式應用程式核准並確認行情權限後，才選擇 Paper Trading，使用核准的主機和應用程式名稱。能透過 ATAS X 看見 MBO，無法證明自製程式也有直連或同時登入的權限。直連不包含 ATAS 原生分類。

## Live Demo 自動部署

每次推送到 [主倉庫](https://github.com/Yamamoto789/cme-monitor) 的 `main`，[Live Demo 工作流程](https://github.com/Yamamoto789/cme-monitor/actions/workflows/pages.yml)會在乾淨環境建置主圖和 ES／NQ 回放，通過離線測試後部署到 GitHub Pages。其他分支不發布。建置或測試失敗時，線上保留上次成功的版本。也可以在 Actions 選擇 `main` 手動重跑。

- [線上版本](https://yamamoto789.github.io/cme-monitor/version.txt)顯示部署的提交 SHA。舊的 [Demo 網址](https://yamamoto789.github.io/cme-monitor-demo/)和回放書籤會轉往新版。
- 本機執行 `npm run build:demo` 和 `npm run test:demo` 即可驗證。輸出在 `dist/`，不用提交產生的 HTML，也不用推送第二個倉庫。
- 工作流程只發布主圖、回放、MIT 授權檔和版本號。無須交易帳號、Rithmic SDK 或跨倉庫存取憑證。
- 回放使用已公開的 [147 幀合成快照](replay/fixtures/pulse.json)。修改播放介面時會自動重建。若修改 Rust 合成情境，請先在具備本機 SDK 的環境執行 `npm run refresh:pulse`，核對並提交更新後的快照。
- npm 的 `private` 和 Cargo 的 `publish = false` 避免誤發套件到套件登錄站。程式碼可在 GitHub 公開取得，使用 MIT 授權。

## 原始碼導覽

- [圖表與辨識](replay/src/) 包含 TypeScript 圖表、[MBP 規則](replay/src/mbp-signals.ts)、[MBO 分析](replay/src/mbo-lab.ts)與[ATAS 比對](replay/src/atas-audit.ts)。修改後執行 `npm run build` 產生 JavaScript。
- [Rust 訂單簿](rust-core/)與[行情閘道](rust-gateway/)負責逐筆委託、成交配對、快照與本機行情傳輸。
- [ATAS X 指標](atas-mbo-bridge/AtasBridge.cs)透過本機通訊端把資料交給閘道。
- [BTC 永續深度服務](depth-service/README.md)和[macOS 背景錄製器](recorder/README.md)為獨立選用工具。後者使用 Binance 現貨資料。上述建置和離線測試不會安裝或啟動背景錄製。
