# CME Monitor

## Live Demo 自動部署

- 請在主倉庫 `Yamamoto789/cme-monitor` 修改程式碼。每次推送至 `main` 都會觸發 [Live Demo 工作流程](.github/workflows/pages.yml)，包含只改文件的提交。其他分支不會發布。
- 更新 Demo 時只需推送主倉庫。舊倉庫 `cme-monitor-demo` 負責轉址，請勿把建置結果複製過去或另外推送。`cme-online` 是獨立專案，不參與這條流程。
- 修改前端或發布流程後，依序執行 `npm ci --ignore-scripts --no-audit --no-fund`、`npm run build:demo` 和 `npm run test:demo`。建置產物在 `dist/`，不提交產生的 HTML。
- 公開回放使用 [147 幀合成快照](replay/fixtures/pulse.json)。一般建置無須行情帳號或 Rithmic SDK。若修改 Rust 合成情境，先在具備本機 SDK 的環境執行 `npm run refresh:pulse`，核對快照差異後一併提交。
- Pages 只發布主圖、ES／NQ 回放、MIT 授權檔與版本號。不得提交或發布帳密、金鑰、第三方 SDK、本機行情頁面、付費行情或錄製檔。

## 確認發布結果

推送後，在 [GitHub Actions](https://github.com/Yamamoto789/cme-monitor/actions/workflows/pages.yml) 核對該次提交的建置、測試與部署結果。確認 [線上版本](https://yamamoto789.github.io/cme-monitor/version.txt) 與目標提交 SHA 一致後，再回報已上線。若建置或測試失敗，線上維持上一個成功版本。修正問題後重新推送，或在 Actions 選擇 `main` 手動重跑。

相關連結包括 [Live Demo](https://yamamoto789.github.io/cme-monitor/)、[ES／NQ 回放](https://yamamoto789.github.io/cme-monitor/pulse/)及 [README 部署說明](README.md#live-demo-自動部署)。
