# 美股篩選網站

自用美股篩選工具：左邊美股列表（清單／小走勢圖／大K線），右邊 filter
（技術指標、基本面、連續 N 日漲跌、籌碼面），每項可調整週期、參數與門檻。
核心範本：「小型股連跌反轉」——市值 3–20 億＋連跌 ≥5 日＋量比 ≥1.5＋
成交金額 ≥US$100 萬＋股價 ≥US$5。

不登入、自用、不宣傳。篩選組合與自選存在瀏覽器本機。

## 架構

```
GitHub Actions (排程)                Cloudflare Worker (代理)
  scripts/build_snapshot.py            worker/src/index.js
  抓 Massive / SEC / FINRA / Nasdaq    代打 Massive 分鐘K
  算指標與基本面 -> site/data/          key 藏 Worker secret
        | commit                          ^ GET /bars
        v                                 |
GitHub Pages (公開 repo)  <--- 瀏覽器 ---+
  site/ 靜態前端，載入快照後即時篩選
```

- **前端**：`site/` 純靜態，部署 GitHub Pages。
- **資料管線**：`scripts/build_snapshot.py`，由 `.github/workflows/update-data.yml`
  排程執行（盤中每 30 分＋盤後），產出 `site/data/` 並 commit 回 repo，
  再由 `.github/workflows/pages.yml` 重新部署。
- **分鐘K代理**：`worker/`，前端點開大圖時經 Worker 抓該檔分鐘K，
  API key 只存在 Worker secret 與 GitHub Secrets，永遠不進前端與 repo。

## John 需要親自做的步驟

1. **註冊 Massive 免費帳號**，取得 API key。
   （免費方案：盤後資料、2 年歷史、5 calls/min。）
2. **建立公開 GitHub repo**（例如 `us-stock-screener`），把本專案 push 上去；
   repo Settings → Pages → Source 選 **GitHub Actions**。
3. **設定 GitHub Secrets**：repo Settings → Secrets and variables → Actions，
   新增：
   - `MASSIVE_API_KEY`：Massive 的 key
   - `SEC_USER_AGENT`：SEC EDGAR 要求的識別字串，格式如 `John your-email@example.com`
4. **首次回補資料**：repo Actions → Update data → Run workflow，
   `backfill_days` 填 `730`（約 2 年曆日、約 504 個交易日；受 5 calls/min 限制約需 100 分鐘，
   中斷可重跑，已抓資料存在 cache 不會重抓）。
5. **部署 Cloudflare Worker**：照 `worker/README.md` 執行
   `npx wrangler deploy` 與 `npx wrangler secret put MASSIVE_API_KEY`
   （同一個 Massive key），取得 `*.workers.dev` 網址。
6. **填入 Worker 網址**：把 Worker 網址填入 `site/index.html` 頂部的 `window.SCREENER_WORKER_URL`，
   分鐘K才會通；日K與篩選不依賴 Worker，沒填也能用。

完成後網站網址形如 `https://s9340353-bot.github.io/us-stock-screener/`。

## 資料限制（誠實說明）

- **歷史只有 2 年**：Massive 免費方案上限，原訂 5 年已下修。200 日均線與
  52 週高低仍可算；更長週期（如月K多年走勢）會比較短。
- **盤後資料**：免費方案不是即時行情。排程雖有盤中每 30 分更新，
  實際資料仍到**前一交易日**收盤；網站會標示資料日期，請勿當即時報價下單。
- **分鐘K受限**：同樣是盤後資料，盤中看不到當日分鐘K，通常收盤後才齊；
  且受 5 calls/min 限制，靠 Worker 30 分鐘快取緩解，連續點很多檔可能被限流。
- **沒有 Forward PE**：需要分析師預估，免費來源不穩定；第一版只做 PE（TTM，
  由 SEC 財報計算）。
- **籌碼面延遲**：機構持股 13F 是季報，季末後約 45 天才齊；
  空單比例 FINRA 每月公布 2 次、結算後約 7 個營業日發布；
  內部人交易 Form 4 每日更新。網站各欄位會標示資料日期。
- **基本面缺值**：小型股與 ADR 財報欄位較不齊，缺值顯示 N/A 且不通過該條件。
- **公開網站**：GitHub Pages 網站任何人有網址都能開（不宣傳、無登入）；
  免費行情授權多為個人使用，這是已知取捨。
- 本站只做篩選與呈現，**不構成投資建議**。

## 本機 demo

```bash
# 1) 跑資料管線 (需要環境變數)
export SEC_USER_AGENT="John your-email@example.com"
python scripts/build_snapshot.py

# 2) 起本機靜態伺服器看前端
python -m http.server 8000 --directory site
# 開 http://localhost:8000

# 3) (選配) 本機跑分鐘K代理
cd worker
echo 'MASSIVE_API_KEY=你的key' > .dev.vars
npx wrangler dev
```

## 目錄

| 路徑 | 說明 |
|---|---|
| `site/` | 前端靜態網站（含 `site/data/` 管線產出，進 repo 供 Pages 使用） |
| `scripts/` | 資料管線 |
| `worker/` | Cloudflare Worker 分鐘K代理 |
| `.github/workflows/` | 資料更新排程與 Pages 部署 |
| `tests/` | 測試 |
| `data_cache/` | 管線原始資料快取（不進 repo，Actions 用 cache 保存） |
