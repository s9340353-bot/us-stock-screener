# 分鐘K代理 Worker

GitHub Pages 前端不能藏 API key，所以分鐘K由這個 Cloudflare Worker 代打 Massive，
key 只存在 Worker secret 裡，不會出現在前端或 repo。

## 端點

- `GET /health` → `{ ok: true, service, time, configured }`
- `GET /bars?symbol=AAPL&interval=5|15|60` →
  `{ symbol, interval, bars: [[ts,o,h,l,c,v],...], source:"massive", delayed:true, note }`
  - `ts` 為毫秒 epoch；`interval` 只允許 5 / 15 / 60
  - 回溯範圍：5分K近 7 曆日、15分K近 14 曆日、60分K近 45 曆日
  - 同 symbol+interval 快取 30 分鐘（省 Massive 免費 5 calls/min 額度）
  - CORS 只允許 `https://s9340353-bot.github.io` 與 `localhost` / `127.0.0.1`
  - 上游 429 或錯誤回 JSON `{ error, message }`，不洩漏 key

> Massive 免費方案是**盤後資料**：分鐘K通常收盤後才齊，盤中最新多為前一交易日。

## 部署步驟（John 親自做）

前置：Cloudflare 帳號、Node.js。

```bash
cd worker
npx wrangler login
npx wrangler deploy
npx wrangler secret put MASSIVE_API_KEY   # 貼上 Massive 免費帳號的 API key
```

部署後會得到網址，形如 `https://us-stock-screener-proxy.<你的子網域>.workers.dev`，
把這個網址填入前端 site 的設定（Worker base URL），分鐘K才會通。

驗證：

```bash
curl https://us-stock-screener-proxy.<你的子網域>.workers.dev/health
curl "https://us-stock-screener-proxy.<你的子網域>.workers.dev/bars?symbol=AAPL&interval=15"
```

## 本機開發

```bash
cd worker
echo 'MASSIVE_API_KEY=你的key' > .dev.vars   # 已被 .gitignore，不要 commit
npx wrangler dev
```

## 注意

- key 絕對不要寫進 `wrangler.toml`、程式碼或 repo；只用 secret / `.dev.vars`。
- 免費 Worker 每日請求上限對自用綽綽有餘；主要瓶頸是 Massive 免費 5 calls/min，
  靠 30 分鐘快取緩解，熱門股票會命中快取。
