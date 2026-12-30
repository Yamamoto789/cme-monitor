# ATAS X 逐筆委託唯讀驗證

本工具檢查目前圖表的逐筆委託 ID、順位、時間欄位和成交配對欄位是否存在。僅輸出彙總統計。正式行情接入請使用 [ATAS X 橋接](../atas-mbo-bridge/README.md)。

## 重測

1. 在已連線的 NQ 圖表用 Indicators → Add custom indicator 載入本資料夾的 CmeMonitor.MboProbe.dll。若剛移除的指標仍在本次平台工作階段的 Custom 內，先查看清單，避免重複加入。
2. 從 Custom 加入 CME Monitor - MBO Probe，選 Apply。建議一次只測一個有歷史柱的圖表，測試期間不要切換合約或開回放。
3. 在此目錄執行 `python3 -B verify.py`。每個實例在 ~/Library/Caches/CmeMonitorMboProbe 暫存一份每秒覆寫的統計，移除指標會刪除該實例狀態。只採用連續有效時間窗，5 秒是檢查用門檻。遇到時鐘誤差或低流動性請延長觀察並核對圖表。
4. 測完只移除該探針並 Apply。自訂指標的安裝副本由 ATAS 另存，從圖表移除和解除安裝是兩件事。

建置使用 .NET 10 SDK，執行 `dotnet build -c Release`。專案僅引用本機 ATAS 程式庫，升級平台後請重新編譯。狀態判定測試執行 `python3 -B -m unittest -v test_verify`。

[ATAS MBO 文件](https://docs.atas.net/en/chart-indicators/market-data/mbo.html) · [macOS 擴充建置與載入](https://docs.atas.net/en/getting-started/project-setup.html)
