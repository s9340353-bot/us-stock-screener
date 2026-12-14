// 美股篩選網站 — 分鐘K代理 Worker
// 前端 (GitHub Pages) 不能藏 API key，所以由這個 Worker 代打 Massive，
// key 只存在 Worker secret (MASSIVE_API_KEY)，絕不回傳給瀏覽器。
//
// 端點:
//   GET /health
//   GET /bars?symbol=AAPL&interval=5|15|60
//     -> { symbol, interval, bars: [[ts, o, h, l, c, v], ...],
//          source: "massive", delayed: true, note: "..." }
//
// Massive 免費方案是盤後 (end-of-day) 資料：分鐘K通常要等收盤後才齊，
// 盤中查到的最新一根多半是前一交易日的。這是資料限制，不是 bug。

const ALLOWED_ORIGIN = "https://s9340353-bot.github.io";
const ALLOWED_INTERVALS = new Set([5, 15, 60]);
// 各週期往回抓的曆日數 (含週末)，避免一次回傳過多根K棒
const LOOKBACK_DAYS = { 5: 7, 15: 14, 60: 45 };
const MAX_BARS = 2000;
const CACHE_SECONDS = 30 * 60;

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (origin === ALLOWED_ORIGIN) return true;
  try {
    const u = new URL(origin);
    // 本機開發: http://localhost:<any port> / http://127.0.0.1:<any port>
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  if (!isAllowedOrigin(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonResponse(body, status, origin, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(origin),
      ...extraHeaders,
    },
  });
}

function errorResponse(status, code, message, origin, extra = {}) {
  return jsonResponse({ error: code, message, ...extra }, status, origin);
}

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

async function handleBars(url, env, origin, ctx) {
  const symbolRaw = url.searchParams.get("symbol") || "";
  const symbol = symbolRaw.trim().toUpperCase();
  // 白名單: 美股代號 (含 BRK.B、BF-B 這類點/連字號)，長度上限 10
  if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(symbol)) {
    return errorResponse(400, "invalid_symbol", "symbol 格式不正確", origin);
  }
  const interval = Number(url.searchParams.get("interval"));
  if (!ALLOWED_INTERVALS.has(interval)) {
    return errorResponse(
      400,
      "invalid_interval",
      "interval 只允許 5、15、60",
      origin,
    );
  }
  if (!env.MASSIVE_API_KEY) {
    return errorResponse(
      500,
      "server_not_configured",
      "Worker 尚未設定 MASSIVE_API_KEY secret",
      origin,
    );
  }

  // Cache API: 同 symbol+interval 30 分鐘內直接回快取，省 Massive 免費額度 (5 calls/min)
  const cache = caches.default;
  const cacheKey = new Request(
    `${url.origin}/bars?symbol=${encodeURIComponent(symbol)}&interval=${interval}`,
    { method: "GET" },
  );
  const cached = await cache.match(cacheKey);
  if (cached) {
    const body = await cached.text();
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Cache": "HIT",
        ...corsHeaders(origin),
      },
    });
  }

  const to = new Date();
  const from = new Date(to.getTime() - LOOKBACK_DAYS[interval] * 86400000);
  const upstream =
    `https://api.massive.com/v2/aggs/ticker/${encodeURIComponent(symbol)}` +
    `/range/${interval}/minute/${isoDate(from)}/${isoDate(to)}` +
    `?adjusted=true&sort=asc&limit=50000`;

  let resp;
  try {
    resp = await fetch(upstream, {
      headers: {
        // key 放 header，不放 URL，避免出現在 log / 錯誤訊息裡
        Authorization: `Bearer ${env.MASSIVE_API_KEY}`,
        Accept: "application/json",
      },
    });
  } catch {
    return errorResponse(502, "upstream_unreachable", "無法連線到 Massive", origin);
  }

  if (resp.status === 429) {
    const retryAfter = resp.headers.get("Retry-After");
    return errorResponse(
      429,
      "upstream_rate_limited",
      "Massive 免費額度 (5 calls/min) 已達上限，請稍後再試",
      origin,
      retryAfter ? { retry_after_seconds: Number(retryAfter) || retryAfter } : {},
    );
  }
  if (!resp.ok) {
    // 不回傳上游 body，避免任何敏感內容外洩；只給狀態碼
    return errorResponse(
      502,
      "upstream_error",
      `Massive 回應錯誤 (HTTP ${resp.status})`,
      origin,
      { upstream_status: resp.status },
    );
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    return errorResponse(502, "upstream_bad_json", "Massive 回應格式異常", origin);
  }

  const results = Array.isArray(data.results) ? data.results : [];
  const bars = results
    .slice(-MAX_BARS)
    .map((r) => [r.t, r.o, r.h, r.l, r.c, r.v]);

  const payload = {
    symbol,
    interval,
    bars,
    source: "massive",
    delayed: true,
    note: "Massive 免費方案為盤後資料，分鐘K通常於收盤後更新，盤中最新資料多為前一交易日。",
  };
  const bodyText = JSON.stringify(payload);

  // 存入快取 (不含 CORS header，命中時再依 Origin 加上)
  const toCache = new Response(bodyText, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
    },
  });
  ctx.waitUntil(cache.put(cacheKey, toCache));

  return new Response(bodyText, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Cache": "MISS",
      ...corsHeaders(origin),
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      if (!isAllowedOrigin(origin)) {
        return errorResponse(403, "origin_not_allowed", "此來源不允許存取", origin);
      }
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (request.method !== "GET") {
      return errorResponse(405, "method_not_allowed", "只允許 GET", origin);
    }
    // 有帶 Origin 的瀏覽器請求必須在白名單內；無 Origin (curl 健康檢查) 放行
    if (origin && !isAllowedOrigin(origin)) {
      return errorResponse(403, "origin_not_allowed", "此來源不允許存取", origin);
    }

    if (url.pathname === "/health") {
      return jsonResponse(
        {
          ok: true,
          service: "us-stock-screener-proxy",
          time: new Date().toISOString(),
          configured: Boolean(env.MASSIVE_API_KEY),
        },
        200,
        origin,
      );
    }
    if (url.pathname === "/bars") {
      return handleBars(url, env, origin, ctx);
    }
    return errorResponse(404, "not_found", "未知路徑", origin);
  },
};
