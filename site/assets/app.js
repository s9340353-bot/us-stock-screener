'use strict';
/* 美股篩選前端（原生 JS + Canvas）
   資料契約見專案計畫：data/snapshot.json、data/history/{SYMBOL}.json、
   分鐘K 經 window.SCREENER_WORKER_URL 代理。載入失敗時用種子示範資料。 */

/* ---------------- 工具 ---------------- */
const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => [...(el || document).querySelectorAll(s)];
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
function fmt(v, digits) {
  if (!isNum(v)) return 'N/A';
  return v.toLocaleString('en-US', { minimumFractionDigits: digits ?? 2, maximumFractionDigits: digits ?? 2 });
}
function fmtPct(v, digits) { return isNum(v) ? (v > 0 ? '+' : '') + fmt(v, digits ?? 2) + '%' : 'N/A'; }
function fmtCap(v) { // 美元 → 億
  if (!isNum(v)) return 'N/A';
  if (v >= 1e12) return fmt(v / 1e12, 2) + '兆';
  if (v >= 1e8) return fmt(v / 1e8, v >= 1e10 ? 0 : 1) + '億';
  return fmt(v / 1e4, 0) + '萬';
}
function fmtVol(v) {
  if (!isNum(v)) return 'N/A';
  if (v >= 1e8) return fmt(v / 1e8, 2) + '億';
  if (v >= 1e4) return fmt(v / 1e4, v >= 1e7 ? 0 : 1) + '萬';
  return fmt(v, 0);
}
function dirClass(v) { return !isNum(v) || v === 0 ? 'flat' : (v > 0 ? 'up' : 'down'); }
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._h); toast._h = setTimeout(() => { t.hidden = true; }, 2600);
}
function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
let uidSeq = 1;
const uid = () => 'c' + (uidSeq++);
function lsGet(key, fallback) {
  try { const v = localStorage.getItem('screener.' + key); return v == null ? fallback : JSON.parse(v); }
  catch (e) { return fallback; }
}
function lsSet(key, value) { try { localStorage.setItem('screener.' + key, JSON.stringify(value)); } catch (e) {} }

/* ---------------- 指標計算（自訂參數用 closes） ---------------- */
function resampleCloses(closes, period) {
  if (!closes || period === 'D') return closes || [];
  const step = period === 'W' ? 5 : 21, out = [];
  for (let i = closes.length - 1; i >= 0; i -= step) out.unshift(closes[i]);
  return out;
}
function smaLast(arr, n) {
  if (!arr || arr.length < n) return null;
  let s = 0; for (let i = arr.length - n; i < arr.length; i++) s += arr[i];
  return s / n;
}
function emaSeries(arr, n) {
  if (!arr || arr.length < n) return [];
  const k = 2 / (n + 1), out = new Array(arr.length).fill(null);
  let ema = smaLast(arr.slice(0, n), n); out[n - 1] = ema;
  for (let i = n; i < arr.length; i++) { ema = arr[i] * k + ema * (1 - k); out[i] = ema; }
  return out;
}
function rsiLast(arr, n) {
  if (!arr || arr.length < n + 1) return null;
  let gain = 0, loss = 0;
  for (let i = arr.length - n; i < arr.length; i++) {
    const d = arr[i] - arr[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = (gain / n) / (loss / n);
  return 100 - 100 / (1 + rs);
}
function streakLast(arr, dir) { // dir=1 連漲, -1 連跌
  if (!arr || arr.length < 2) return null;
  let s = 0;
  for (let i = arr.length - 1; i > 0; i--) {
    const d = arr[i] - arr[i - 1];
    if ((dir > 0 && d > 0) || (dir < 0 && d < 0)) s++; else break;
  }
  return s;
}
function retLast(arr, n) {
  if (!arr || arr.length < n + 1 || !arr[arr.length - 1 - n]) return null;
  return (arr[arr.length - 1] / arr[arr.length - 1 - n] - 1) * 100;
}

/* ---------------- Filter 欄位定義 ----------------
   scale: 使用者輸入值 × scale = 資料原始值（市值以億、量以萬股、金額以萬美元輸入）
   param: 'ma'|'ema'|'rsi'|'ret'|'streak' 可自訂天數並用 closes 即時計算、可選週期 */
const FIELDS = [
  // 價格與規模
  { key: 'price', cat: '價格與規模', label: '股價 (US$)', defOp: '>=', defVal: 5 },
  { key: 'market_cap', cat: '價格與規模', label: '市值 (US$億)', scale: 1e8, defOp: 'between', defVal: 3, defVal2: 20 },
  { key: 'volume', cat: '價格與規模', label: '成交量 (萬股)', scale: 1e4, defOp: '>=', defVal: 50 },
  { key: 'dollar_volume', cat: '價格與規模', label: '成交金額 (US$萬)', scale: 1e4, defOp: '>=', defVal: 100 },
  { key: 'change_pct', cat: '價格與規模', label: '今日漲跌幅 %', defOp: '>', defVal: 0 },
  // 技術指標
  { key: 'ma_dist', cat: '技術指標', label: '股價相對 MA 距離 %', param: 'ma', defParam: 20, defOp: '>', defVal: 0, crossable: true },
  { key: 'ema_dist', cat: '技術指標', label: '股價相對 EMA 距離 %', param: 'ema', defParam: 12, defOp: '>', defVal: 0, crossable: true },
  { key: 'rsi', cat: '技術指標', label: 'RSI', param: 'rsi', defParam: 14, defOp: '<', defVal: 30, crossable: true },
  { key: 'macd_hist', cat: '技術指標', label: 'MACD 柱狀圖', defOp: '>', defVal: 0 },
  { key: 'macd', cat: '技術指標', label: 'MACD DIF', defOp: '>', defVal: 0 },
  { key: 'kd_k', cat: '技術指標', label: 'KD K值', defOp: '<', defVal: 20 },
  { key: 'kd_d', cat: '技術指標', label: 'KD D值', defOp: '<', defVal: 20 },
  { key: 'bb_pctb', cat: '技術指標', label: '布林 %B (0–1)', defOp: '<', defVal: 0.2 },
  { key: 'bb_width', cat: '技術指標', label: '布林通道寬度 %', defOp: '<', defVal: 10 },
  { key: 'dist_high52_pct', cat: '技術指標', label: '距52週高點 %（負值）', defOp: '>=', defVal: -5 },
  { key: 'dist_low52_pct', cat: '技術指標', label: '距52週低點 %', defOp: '<=', defVal: 15 },
  { key: 'vol_ratio20', cat: '技術指標', label: '量比（對20日均量）', defOp: '>=', defVal: 1.5 },
  { key: 'atr14', cat: '技術指標', label: 'ATR(14)', defOp: '>', defVal: 0 },
  { key: 'adx14', cat: '技術指標', label: 'ADX(14) 趨勢強度', defOp: '>=', defVal: 25 },
  { key: 'obv_trend', cat: '技術指標', label: 'OBV 趨勢（正=上升）', defOp: '>', defVal: 0 },
  { key: 'vwap_dist', cat: '技術指標', label: '股價相對 VWAP 距離 %', defOp: '>', defVal: 0 },
  { key: 'gap_pct', cat: '技術指標', label: '今日跳空 %', defOp: '>', defVal: 2 },
  // 連續N日 / 動能
  { key: 'streak_up', cat: '連續N日／動能', label: '連續上漲天數', param: 'streak', defOp: '>=', defVal: 3 },
  { key: 'streak_down', cat: '連續N日／動能', label: '連續下跌天數', param: 'streak', defOp: '>=', defVal: 5 },
  { key: 'ret_pct', cat: '連續N日／動能', label: 'N日漲跌幅 %', param: 'ret', defParam: 5, defOp: '<', defVal: -10 },
  { key: 'vol_streak_up', cat: '連續N日／動能', label: '連續量增天數', defOp: '>=', defVal: 2 },
  { key: 'vol_streak_down', cat: '連續N日／動能', label: '連續量縮天數', defOp: '>=', defVal: 2 },
  { key: 'above_ma20_days', cat: '連續N日／動能', label: '連續站上 MA20 天數', defOp: '>=', defVal: 5 },
  { key: 'new_high20', cat: '連續N日／動能', label: '創20日新高 (1=是)', defOp: '==', defVal: 1 },
  { key: 'new_low20', cat: '連續N日／動能', label: '創20日新低 (1=是)', defOp: '==', defVal: 1 },
  { key: 'red_streak', cat: '連續N日／動能', label: '連續紅K天數', defOp: '>=', defVal: 3 },
  { key: 'black_streak', cat: '連續N日／動能', label: '連續黑K天數', defOp: '>=', defVal: 3 },
  // 基本面
  { key: 'pe', cat: '基本面', label: 'PE (TTM)', defOp: 'between', defVal: 0, defVal2: 20 },
  { key: 'div_yield', cat: '基本面', label: '股息殖利率 %', defOp: '>=', defVal: 3 },
  { key: 'div_years', cat: '基本面', label: '連續配息年數', defOp: '>=', defVal: 5 },
  { key: 'roe', cat: '基本面', label: 'ROE %', defOp: '>=', defVal: 10 },
  { key: 'roa', cat: '基本面', label: 'ROA %', defOp: '>=', defVal: 5 },
  { key: 'gross_margin', cat: '基本面', label: '毛利率 %', defOp: '>=', defVal: 30 },
  { key: 'op_margin', cat: '基本面', label: '營益率 %', defOp: '>=', defVal: 10 },
  { key: 'net_margin', cat: '基本面', label: '淨利率 %', defOp: '>=', defVal: 10 },
  { key: 'rev_growth', cat: '基本面', label: '營收成長率 %', defOp: '>=', defVal: 10 },
  { key: 'eps_growth', cat: '基本面', label: 'EPS 成長率 %', defOp: '>=', defVal: 10 },
  { key: 'debt_ratio', cat: '基本面', label: '負債比 %', defOp: '<', defVal: 60 },
  { key: 'current_ratio', cat: '基本面', label: '流動比', defOp: '>=', defVal: 1.5 },
  { key: 'fcf', cat: '基本面', label: '自由現金流 (US$億)', scale: 1e8, defOp: '>', defVal: 0 },
  // 籌碼面
  { key: 'inst_pct', cat: '籌碼面', label: '機構持股比例 % (13F)', defOp: '>=', defVal: 50 },
  { key: 'inst_change_pct', cat: '籌碼面', label: '機構持股季變化 %', defOp: '>', defVal: 0 },
  { key: 'insider_net_30d', cat: '籌碼面', label: '內部人30日淨買賣 (US$萬)', scale: 1e4, defOp: '>', defVal: 0 },
  { key: 'insider_net_90d', cat: '籌碼面', label: '內部人90日淨買賣 (US$萬)', scale: 1e4, defOp: '>', defVal: 0 },
  { key: 'short_pct', cat: '籌碼面', label: '空單比例 % (FINRA)', defOp: '>=', defVal: 10 },
  { key: 'days_to_cover', cat: '籌碼面', label: '空單回補天數', defOp: '>=', defVal: 3 },
];
const FIELD_MAP = Object.fromEntries(FIELDS.map(f => [f.key, f]));
const OPS = [
  { v: '>', t: '大於' }, { v: '>=', t: '大於等於' }, { v: '<', t: '小於' },
  { v: '<=', t: '小於等於' }, { v: 'between', t: '介於' }, { v: '==', t: '等於' },
  { v: 'cross_up', t: '上穿' }, { v: 'cross_down', t: '下穿' },
];
const OP_TEXT = Object.fromEntries(OPS.map(o => [o.v, o.t]));

function condValue(sym, cond) {
  const f = FIELD_MAP[cond.field];
  if (!f) return null;
  const closes = resampleCloses(sym.closes, cond.period || 'D');
  switch (f.param) {
    case 'ma': {
      const ma = smaLast(closes, cond.param);
      return ma && closes.length ? (closes[closes.length - 1] / ma - 1) * 100 : null;
    }
    case 'ema': {
      const s = emaSeries(closes, cond.param), last = s[s.length - 1];
      return isNum(last) && closes.length ? (closes[closes.length - 1] / last - 1) * 100 : null;
    }
    case 'rsi': return rsiLast(closes, cond.param);
    case 'ret': return retLast(closes, cond.param);
    case 'streak': return streakLast(closes, cond.field === 'streak_up' ? 1 : -1);
    default: break;
  }
  if (cond.field === 'vwap_dist') {
    return isNum(sym.vwap) && sym.vwap > 0 && isNum(sym.price) ? (sym.price / sym.vwap - 1) * 100 : null;
  }
  const v = sym[cond.field];
  return isNum(v) ? v : null;
}
function condPrevValue(sym, cond) { // 上穿/下穿用：前一根的值
  const closesAll = resampleCloses(sym.closes, cond.period || 'D');
  if (closesAll.length < 3) return null;
  const closes = closesAll.slice(0, -1);
  const f = FIELD_MAP[cond.field];
  if (f.param === 'ma') { const ma = smaLast(closes, cond.param); return ma ? (closes[closes.length - 1] / ma - 1) * 100 : null; }
  if (f.param === 'ema') { const s = emaSeries(closes, cond.param), l = s[s.length - 1]; return isNum(l) ? (closes[closes.length - 1] / l - 1) * 100 : null; }
  if (f.param === 'rsi') return rsiLast(closes, cond.param);
  return null;
}
function evalCond(sym, cond) {
  const f = FIELD_MAP[cond.field];
  const raw = condValue(sym, cond);
  if (raw == null) return { pass: false, missing: true };
  const scale = f.scale || 1;
  const v = cond.v * scale, v2 = (cond.v2 ?? 0) * scale;
  switch (cond.op) {
    case '>': return { pass: raw > v };
    case '>=': return { pass: raw >= v };
    case '<': return { pass: raw < v };
    case '<=': return { pass: raw <= v };
    case '==': return { pass: raw === v };
    case 'between': return { pass: raw >= Math.min(v, v2) && raw <= Math.max(v, v2) };
    case 'cross_up': case 'cross_down': {
      const prev = condPrevValue(sym, cond);
      if (prev == null) return { pass: false, missing: true };
      return { pass: cond.op === 'cross_up' ? (prev <= v && raw > v) : (prev >= v && raw < v) };
    }
    default: return { pass: false };
  }
}
function makeCond(fieldKey, overrides) {
  const f = FIELD_MAP[fieldKey];
  return Object.assign({
    id: uid(), field: fieldKey, op: f.defOp, v: f.defVal, v2: f.defVal2 ?? 0,
    param: f.defParam || 14, period: 'D', expanded: false,
  }, overrides || {});
}

/* ---------------- 預設範本 ---------------- */
const PRESETS = [
  { name: '強勢突破', desc: '近52週高＋量增＋站上MA20', conds: [
    ['price', { op: '>=', v: 5 }], ['dist_high52_pct', { op: '>=', v: -5 }],
    ['vol_ratio20', { op: '>=', v: 1.5 }], ['ma_dist', { param: 20, op: '>', v: 0 }],
    ['ret_pct', { param: 20, op: '>', v: 5 }]] },
  { name: '趨勢多頭', desc: '均線多頭排列＋ADX', conds: [
    ['ma_dist', { param: 5, op: '>', v: 0 }], ['ma_dist', { param: 20, op: '>', v: 0 }],
    ['ma_dist', { param: 60, op: '>', v: 0 }], ['adx14', { op: '>=', v: 20 }]] },
  { name: '超跌反彈', desc: 'RSI低＋跌深＋近52週低', conds: [
    ['rsi', { param: 14, op: '<', v: 30 }], ['ret_pct', { param: 20, op: '<', v: -10 }],
    ['dist_low52_pct', { op: '<=', v: 15 }]] },
  { name: '連漲動能', desc: '連漲3日＋量增', conds: [
    ['streak_up', { op: '>=', v: 3 }], ['vol_ratio20', { op: '>=', v: 1.2 }],
    ['ret_pct', { param: 5, op: '>', v: 3 }]] },
  { name: '高股息', desc: '殖利率≥3%＋連續配息', conds: [
    ['div_yield', { op: '>=', v: 3 }], ['div_years', { op: '>=', v: 5 }],
    ['pe', { op: 'between', v: 0, v2: 25 }], ['market_cap', { op: '>=', v: 100 }]] },
  { name: '成長股', desc: '營收/EPS高成長', conds: [
    ['rev_growth', { op: '>=', v: 15 }], ['eps_growth', { op: '>=', v: 15 }],
    ['roe', { op: '>=', v: 10 }]] },
  { name: '價值股', desc: '低PE＋ROE不差', conds: [
    ['pe', { op: 'between', v: 0, v2: 15 }], ['roe', { op: '>=', v: 10 }],
    ['debt_ratio', { op: '<', v: 60 }]] },
  { name: '小型股連跌反轉', desc: '市值3–20億＋連跌≥5＋量比≥1.5', core: true, conds: [
    ['market_cap', { op: 'between', v: 3, v2: 20 }], ['streak_down', { op: '>=', v: 5 }],
    ['vol_ratio20', { op: '>=', v: 1.5 }], ['dollar_volume', { op: '>=', v: 100 }],
    ['price', { op: '>=', v: 5 }]] },
];

/* ---------------- 示範資料（種子亂數，snapshot 載入失敗時） ---------------- */
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function demoSnapshot() {
  const rnd = mulberry32(20261215);
  const base = [
    ['AAPL','Apple Inc.','NASDAQ','stock','Technology'],['MSFT','Microsoft','NASDAQ','stock','Technology'],
    ['NVDA','NVIDIA','NASDAQ','stock','Technology'],['AMZN','Amazon.com','NASDAQ','stock','Consumer Discretionary'],
    ['GOOGL','Alphabet','NASDAQ','stock','Communication'],['META','Meta Platforms','NASDAQ','stock','Communication'],
    ['TSLA','Tesla','NASDAQ','stock','Consumer Discretionary'],['BRK.B','Berkshire Hathaway','NYSE','stock','Financials'],
    ['JPM','JPMorgan Chase','NYSE','stock','Financials'],['XOM','Exxon Mobil','NYSE','stock','Energy'],
    ['UNH','UnitedHealth','NYSE','stock','Health Care'],['WMT','Walmart','NYSE','stock','Consumer Staples'],
    ['PG','Procter & Gamble','NYSE','stock','Consumer Staples'],['HD','Home Depot','NYSE','stock','Consumer Discretionary'],
    ['MA','Mastercard','NYSE','stock','Financials'],['COST','Costco','NASDAQ','stock','Consumer Staples'],
    ['AVGO','Broadcom','NASDAQ','stock','Technology'],['PEP','PepsiCo','NASDAQ','stock','Consumer Staples'],
    ['KO','Coca-Cola','NYSE','stock','Consumer Staples'],['MRK','Merck','NYSE','stock','Health Care'],
    ['SPY','SPDR S&P 500 ETF','AMEX','etf','ETF'],['QQQ','Invesco QQQ Trust','NASDAQ','etf','ETF'],
    ['IWM','iShares Russell 2000','AMEX','etf','ETF'],['DIA','SPDR Dow Jones','AMEX','etf','ETF'],
    ['TSM','Taiwan Semiconductor ADR','NYSE','adr','Technology'],['BABA','Alibaba ADR','NYSE','adr','Consumer Discretionary'],
    ['ASML','ASML Holding ADR','NASDAQ','adr','Technology'],['NVO','Novo Nordisk ADR','NYSE','adr','Health Care'],
  ];
  const sectors = ['Technology','Health Care','Financials','Industrials','Consumer Discretionary','Energy','Materials','Utilities','Real Estate','Communication'];
  const wordsA = ['Nova','Apex','Summit','Pioneer','Harbor','Vertex','Quantum','Silver','Cedar','Orbit','Beacon','Falcon','Marble','Cinder','Lumen','Atlas'];
  const wordsB = ['Systems','Therapeutics','Energy','Networks','Robotics','Materials','Foods','Devices','Cloud','Genomics','Motors','Labs'];
  for (let i = 0; i < 56; i++) {
    const sym = 'D' + String.fromCharCode(65 + (i % 26)) + String.fromCharCode(65 + Math.floor(i / 26)) + 'X';
    base.push([sym, wordsA[i % wordsA.length] + ' ' + wordsB[(i * 7) % wordsB.length] + ' (示範)',
      i % 3 === 0 ? 'NYSE' : (i % 3 === 1 ? 'NASDAQ' : 'AMEX'), 'stock', sectors[i % sectors.length]]);
  }
  const symbols = base.map(([symbol, name, exchange, type, sector], idx) => {
    const smallReversal = idx >= 28 && idx < 38; // 小型股連跌範例
    let price = type === 'etf' ? 120 + rnd() * 420 : 6 + rnd() * 320;
    const drift = (rnd() - 0.47) * 0.0016, vol = 0.011 + rnd() * 0.02;
    const closes = [];
    let p = price * (0.55 + rnd() * 0.7);
    for (let d = 0; d < 300; d++) { p *= 1 + drift + (rnd() - 0.5) * 2 * vol; closes.push(+p.toFixed(2)); }
    if (smallReversal) { // 最後 6 日連跌
      let q = 9 + rnd() * 22;
      for (let d = 294; d < 300; d++) { q *= 1 - (0.018 + rnd() * 0.03); closes[d] = +q.toFixed(2); }
    }
    price = closes[closes.length - 1];
    const baseVol = smallReversal ? 3e5 + rnd() * 7e5 : 2e5 + rnd() * 4e7;
    const volumes = [];
    for (let d = 0; d < 60; d++) volumes.push(Math.round(baseVol * (0.55 + rnd())));
    if (smallReversal) volumes[59] = Math.round(baseVol * (2.1 + rnd()));
    const avgVol20 = volumes.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
    const volume = volumes[59];
    const shares = smallReversal ? (3e8 + rnd() * 1.5e9) / price
      : type === 'etf' ? 0 : (2e9 + rnd() * 2.8e12) / price;
    const hi52 = Math.max(...closes.slice(-252)), lo52 = Math.min(...closes.slice(-252));
    const ema12s = emaSeries(closes, 12), ema26s = emaSeries(closes, 26);
    const macd = (ema12s[299] ?? 0) - (ema26s[299] ?? 0);
    const isEtf = type === 'etf';
    return {
      symbol, name, exchange, type, sector, industry: sector,
      price, change_pct: +(retLast(closes, 1) ?? 0).toFixed(2),
      volume, vol_ratio20: +(volume / avgVol20).toFixed(2),
      dollar_volume: Math.round(price * volume),
      market_cap: isEtf ? null : Math.round(price * shares),
      pe: isEtf ? null : +(6 + rnd() * 55).toFixed(1),
      div_yield: isEtf ? +(0.6 + rnd() * 1.6).toFixed(2) : (rnd() < 0.35 ? 0 : +(rnd() * 4.5).toFixed(2)),
      div_years: isEtf ? null : Math.floor(rnd() * 28),
      rsi14: +(rsiLast(closes, 14) ?? 50).toFixed(1),
      dist_high52_pct: +((price / hi52 - 1) * 100).toFixed(1),
      dist_low52_pct: +((price / lo52 - 1) * 100).toFixed(1),
      ma5: smaLast(closes, 5), ma20: smaLast(closes, 20), ma60: smaLast(closes, 60),
      ma120: smaLast(closes, 120), ma200: smaLast(closes, 200),
      ema12: ema12s[299], ema26: ema26s[299],
      macd: +macd.toFixed(3), macd_signal: +(macd * 0.82).toFixed(3), macd_hist: +(macd * 0.18).toFixed(3),
      kd_k: +(rnd() * 100).toFixed(1), kd_d: +(rnd() * 100).toFixed(1),
      bb_pctb: +(rnd()).toFixed(2), bb_width: +(4 + rnd() * 22).toFixed(1),
      atr14: +(price * (0.012 + rnd() * 0.03)).toFixed(2), adx14: +(10 + rnd() * 38).toFixed(1),
      obv_trend: +((rnd() - 0.45) * 2).toFixed(2),
      vwap: +(price * (1 + (rnd() - 0.5) * 0.01)).toFixed(2),
      gap_pct: +((rnd() - 0.5) * 5).toFixed(2),
      streak_up: streakLast(closes, 1), streak_down: streakLast(closes, -1),
      ret5_pct: +(retLast(closes, 5) ?? 0).toFixed(2), ret20_pct: +(retLast(closes, 20) ?? 0).toFixed(2),
      vol_streak_up: Math.floor(rnd() * 4), vol_streak_down: Math.floor(rnd() * 4),
      above_ma20_days: Math.floor(rnd() * 30),
      new_high20: price >= Math.max(...closes.slice(-20)) ? 1 : 0,
      new_low20: price <= Math.min(...closes.slice(-20)) ? 1 : 0,
      red_streak: Math.floor(rnd() * 5), black_streak: smallReversal ? 6 : Math.floor(rnd() * 5),
      roe: isEtf ? null : +((rnd() - 0.18) * 45).toFixed(1),
      roa: isEtf ? null : +((rnd() - 0.15) * 22).toFixed(1),
      gross_margin: isEtf ? null : +(8 + rnd() * 62).toFixed(1),
      op_margin: isEtf ? null : +((rnd() - 0.2) * 38).toFixed(1),
      net_margin: isEtf ? null : +((rnd() - 0.22) * 34).toFixed(1),
      rev_growth: isEtf ? null : +((rnd() - 0.32) * 55).toFixed(1),
      eps_growth: isEtf ? null : +((rnd() - 0.35) * 80).toFixed(1),
      debt_ratio: isEtf ? null : +(12 + rnd() * 68).toFixed(1),
      current_ratio: isEtf ? null : +(0.6 + rnd() * 2.6).toFixed(2),
      fcf: isEtf ? null : Math.round((rnd() - 0.3) * 4e10),
      inst_pct: +(18 + rnd() * 78).toFixed(1),
      inst_change_pct: +((rnd() - 0.46) * 9).toFixed(2),
      insider_net_30d: Math.round((rnd() - 0.58) * 6e6),
      insider_net_90d: Math.round((rnd() - 0.55) * 1.6e7),
      short_pct: +(0.4 + rnd() * 24).toFixed(1),
      days_to_cover: +(0.4 + rnd() * 7).toFixed(1),
      closes, volumes,
    };
  });
  return { generated_at: new Date().toISOString(), data_date: '示範', source: 'demo', demo: true, symbols };
}

/* ---------------- 狀態 ---------------- */
const state = {
  symbols: [], bySymbol: new Map(), filtered: [], missingCount: 0,
  view: lsGet('view', 'list'), sparkRange: 63,
  groups: [{ id: uid(), logic: 'AND', conds: [] }],
  groupLogic: 'AND', activeGroupId: null,
  sortKey: 'market_cap', sortDir: -1,
  favorites: new Set(lsGet('favorites', [])),
  onlyFav: false, search: '', selected: null,
  chartTf: 'D', chartRange: 252, cardsShown: 60,
  historyCache: new Map(), compareCache: new Map(),
};
state.activeGroupId = state.groups[0].id;

function universePass(sym) {
  const t = sym.type || 'stock';
  if (t === 'stock' && !$('#uniStock').checked) return false;
  if (t === 'etf' && !$('#uniEtf').checked) return false;
  if (t === 'adr' && !$('#uniAdr').checked) return false;
  const ex = $('#uniExchange').value;
  if (ex && sym.exchange !== ex) return false;
  const sec = $('#uniSector').value;
  if (sec && sym.sector !== sec) return false;
  if (state.onlyFav && !state.favorites.has(sym.symbol)) return false;
  if (state.search) {
    const q = state.search.toLowerCase();
    if (!sym.symbol.toLowerCase().includes(q) && !(sym.name || '').toLowerCase().includes(q)) return false;
  }
  return true;
}
function applyFilters() {
  const activeGroups = state.groups.filter(g => g.conds.length);
  let missing = 0;
  state.filtered = state.symbols.filter(sym => {
    if (!universePass(sym)) return false;
    if (!activeGroups.length) return true;
    let symMissing = false;
    const groupResults = activeGroups.map(g => {
      const results = g.conds.map(c => {
        const r = evalCond(sym, c);
        if (r.missing) symMissing = true;
        return r.pass;
      });
      return g.logic === 'AND' ? results.every(Boolean) : results.some(Boolean);
    });
    if (symMissing) missing++;
    return state.groupLogic === 'AND' ? groupResults.every(Boolean) : groupResults.some(Boolean);
  });
  // 缺值數需含未通過者：另行統計（僅在有條件時）
  if (activeGroups.length) {
    missing = 0;
    for (const sym of state.symbols) {
      if (!universePass(sym)) continue;
      let m = false;
      for (const g of activeGroups) for (const c of g.conds) if (evalCond(sym, c).missing) { m = true; break; }
      if (m) missing++;
    }
  }
  state.missingCount = missing;
  sortFiltered();
  renderResults();
}
function sortFiltered() {
  const k = state.sortKey, dir = state.sortDir;
  state.filtered.sort((a, b) => {
    const va = a[k], vb = b[k];
    if (typeof va === 'string' || typeof vb === 'string')
      return String(va ?? '').localeCompare(String(vb ?? '')) * dir;
    const na = isNum(va) ? va : -Infinity, nb = isNum(vb) ? vb : -Infinity;
    return (na - nb) * dir;
  });
}
function condSummary(cond) {
  const f = FIELD_MAP[cond.field];
  const paramTxt = f.param && f.param !== 'streak' ? `(${cond.param})` : '';
  const periodTxt = cond.period !== 'D' ? (cond.period === 'W' ? '周' : '月') : '';
  if (cond.op === 'between') return `${periodTxt}${paramTxt} ${cond.v}–${cond.v2}`;
  return `${periodTxt}${paramTxt} ${OP_TEXT[cond.op]} ${cond.v}`;
}

/* ---------------- 小走勢圖 ---------------- */
function drawSpark(canvas, closes, w, h) {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = w * dpr; canvas.height = h * dpr;
  canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  const data = (closes || []).slice(-state.sparkRange);
  if (data.length < 2) return;
  const min = Math.min(...data), max = Math.max(...data), span = (max - min) || 1;
  const up = data[data.length - 1] >= data[0];
  ctx.strokeStyle = up ? cssVar('--up') : cssVar('--down');
  ctx.lineWidth = 1.6; ctx.beginPath();
  data.forEach((v, i) => {
    const x = i / (data.length - 1) * (w - 2) + 1;
    const y = h - 3 - (v - min) / span * (h - 6);
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.stroke();
}

/* ---------------- 清單（虛擬捲動） ---------------- */
const LIST_COLS = [
  { label: '', key: null },
  { label: '代號／公司', key: 'symbol' },
  { label: '現價／漲跌', key: 'change_pct' },
  { label: '走勢', key: null },
  { label: '成交量／量比', key: 'volume', hideMobile: true },
  { label: '市值', key: 'market_cap' },
  { label: 'PE／殖利率', key: 'pe', hideMobile: true },
  { label: 'RSI', key: 'rsi14', hideMobile: true },
  { label: '52週位置', key: 'dist_high52_pct', hideMobile: true },
  { label: '產業', key: 'sector', hideMobile: true },
];
const ROW_H = 54;
function renderListHead() {
  $('#listHead').innerHTML = LIST_COLS.map(c => {
    const arrow = c.key && state.sortKey === c.key ? (state.sortDir === 1 ? ' ▲' : ' ▼') : '';
    const cls = [c.key ? 'sortable' : '', c.hideMobile ? 'col-hide-mobile' : ''].join(' ');
    return `<div class="${cls}" ${c.key ? `data-sort="${c.key}"` : ''}>${c.label}${arrow}</div>`;
  }).join('');
  $$('#listHead [data-sort]').forEach(el => el.addEventListener('click', () => {
    const k = el.dataset.sort;
    if (state.sortKey === k) state.sortDir *= -1;
    else { state.sortKey = k; state.sortDir = k === 'symbol' || k === 'sector' ? 1 : -1; }
    sortFiltered(); renderListHead(); renderListRows(true);
  }));
}
function pos52Pct(sym) {
  if (!isNum(sym.dist_high52_pct) || !isNum(sym.dist_low52_pct)) return null;
  const hi = 1 / (1 + sym.dist_high52_pct / 100), lo = 1 / (1 + sym.dist_low52_pct / 100);
  // price 正規化為 1：lo<=1<=hi（hi 為 52週高/現價）
  if (hi === lo) return 50;
  return clamp((1 - lo) / (hi - lo) * 100, 0, 100);
}
function rowHtml(sym, top) {
  const fav = state.favorites.has(sym.symbol);
  const pos = pos52Pct(sym);
  return `<div class="list-row ${state.selected === sym.symbol ? 'selected' : ''}" data-sym="${sym.symbol}" style="top:${top}px">
    <button class="star ${fav ? 'on' : ''}" data-star="${sym.symbol}" title="自選">${fav ? '★' : '☆'}</button>
    <div><div class="sym">${sym.symbol} <span class="sub-num">${sym.exchange || ''}${sym.type === 'etf' ? ' · ETF' : sym.type === 'adr' ? ' · ADR' : ''}</span></div>
      <div class="co-name">${sym.name || ''}</div></div>
    <div class="num">${fmt(sym.price)}<br><span class="${dirClass(sym.change_pct)}">${fmtPct(sym.change_pct)}</span></div>
    <canvas class="spark" data-spark="${sym.symbol}"></canvas>
    <div class="num col-hide-mobile">${fmtVol(sym.volume)}<br><span class="sub-num">量比 ${fmt(sym.vol_ratio20)}</span></div>
    <div class="num">${fmtCap(sym.market_cap)}</div>
    <div class="num col-hide-mobile">${fmt(sym.pe, 1)}<br><span class="sub-num">${isNum(sym.div_yield) ? fmt(sym.div_yield) + '%' : 'N/A'}</span></div>
    <div class="num col-hide-mobile">${fmt(sym.rsi14, 0)}</div>
    <div class="col-hide-mobile"><span class="sub-num">距高 ${fmtPct(sym.dist_high52_pct, 0)}</span>
      <div class="pos52">${pos == null ? '' : `<i style="left:calc(${pos}% - 2px)"></i>`}</div></div>
    <div class="co-name col-hide-mobile">${sym.sector || 'N/A'}</div>
  </div>`;
}
function renderListRows(resetScroll) {
  const scroller = $('#listScroll'), spacer = $('#listSpacer');
  if (resetScroll) scroller.scrollTop = 0;
  spacer.style.height = state.filtered.length * ROW_H + 'px';
  $('#listEmpty').hidden = state.filtered.length > 0;
  const start = Math.max(0, Math.floor(scroller.scrollTop / ROW_H) - 4);
  const count = Math.ceil(scroller.clientHeight / ROW_H) + 9;
  const slice = state.filtered.slice(start, start + count);
  spacer.innerHTML = slice.map((s, i) => rowHtml(s, (start + i) * ROW_H)).join('');
  slice.forEach(s => {
    const c = spacer.querySelector(`canvas[data-spark="${CSS.escape(s.symbol)}"]`);
    if (c) drawSpark(c, s.closes, 104, 34);
  });
  bindRowEvents(spacer);
}
function bindRowEvents(root) {
  $$('[data-star]', root).forEach(btn => btn.addEventListener('click', e => {
    e.stopPropagation(); toggleFav(btn.dataset.star);
  }));
  $$('.list-row,.card', root).forEach(el => el.addEventListener('click', () => openChart(el.dataset.sym)));
}
function toggleFav(symbol) {
  state.favorites.has(symbol) ? state.favorites.delete(symbol) : state.favorites.add(symbol);
  lsSet('favorites', [...state.favorites]);
  if (state.onlyFav) applyFilters(); else renderResults();
}

/* ---------------- 小走勢圖卡片 ---------------- */
function renderCards() {
  const grid = $('#cardsGrid');
  const slice = state.filtered.slice(0, state.cardsShown);
  grid.innerHTML = slice.map(sym => {
    const fav = state.favorites.has(sym.symbol);
    return `<div class="card" data-sym="${sym.symbol}">
      <div class="card-top"><div><span class="sym">${sym.symbol}</span>
        <div class="co-name">${sym.name || ''}</div></div>
        <button class="star ${fav ? 'on' : ''}" data-star="${sym.symbol}">${fav ? '★' : '☆'}</button></div>
      <div class="num" style="font-size:18px;font-weight:700">${fmt(sym.price)}
        <span class="${dirClass(sym.change_pct)}" style="font-size:14px">${fmtPct(sym.change_pct)}</span></div>
      <canvas class="spark" data-spark="${sym.symbol}"></canvas>
      <div class="card-meta"><span>市值 ${fmtCap(sym.market_cap)}</span><span>量比 ${fmt(sym.vol_ratio20)}</span><span>RSI ${fmt(sym.rsi14, 0)}</span></div>
    </div>`;
  }).join('');
  slice.forEach(s => {
    const c = grid.querySelector(`canvas[data-spark="${CSS.escape(s.symbol)}"]`);
    if (c) drawSpark(c, s.closes, 182, 52);
  });
  bindRowEvents(grid);
  $('#cardsEmpty').hidden = state.filtered.length > 0;
  $('#btnMoreCards').hidden = state.filtered.length <= state.cardsShown;
  $('#btnMoreCards').textContent = `載入更多（已顯示 ${slice.length}／${state.filtered.length}）`;
}
function renderResults() {
  const txt = `符合 ${state.filtered.length.toLocaleString()} 檔`;
  $('#resultCount').textContent = txt;
  $('#filterCount').textContent = txt;
  $('#missingInfo').textContent = state.missingCount
    ? `其中 ${state.missingCount.toLocaleString()} 檔因條件欄位缺值（N/A）未通過或部分條件無法判斷。` : '';
  if (state.view === 'list') renderListRows(false);
  else if (state.view === 'cards') renderCards();
}
function setView(view) {
  state.view = view; lsSet('view', view);
  $$('#viewSwitch button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $('#listView').hidden = view !== 'list';
  $('#cardsView').hidden = view !== 'cards';
  $('#chartView').hidden = view !== 'chart';
  if (view === 'list') renderListRows(false);
  if (view === 'cards') renderCards();
  if (view === 'chart') drawBigChart();
}

/* ---------------- Filter UI ---------------- */
function renderPresets() {
  $('#presetGrid').innerHTML = PRESETS.map((p, i) =>
    `<button data-preset="${i}" class="${p.core ? 'core' : ''}">${p.core ? '⭐ ' : ''}${p.name}<small>${p.desc}</small></button>`).join('');
  $$('#presetGrid [data-preset]').forEach(btn => btn.addEventListener('click', () => {
    const p = PRESETS[+btn.dataset.preset];
    state.groups = [{ id: uid(), logic: 'AND', conds: p.conds.map(([k, o]) => makeCond(k, o)) }];
    state.groupLogic = 'AND'; state.activeGroupId = state.groups[0].id;
    syncGroupLogic(); renderGroups(); renderCatalog(); applyFilters();
    toast(`已套用範本「${p.name}」`);
    closeDrawerOnMobile();
  }));
}
function syncGroupLogic() {
  $$('#groupLogicSwitch button').forEach(b => b.classList.toggle('active', b.dataset.gl === state.groupLogic));
}
function renderGroups() {
  const box = $('#groupsBox');
  box.innerHTML = state.groups.map((g, gi) => `
    <div class="group-box" data-group="${g.id}">
      <div class="group-head">
        <span class="gname ${state.activeGroupId === g.id ? 'active-group' : ''}" data-activate="${g.id}"
          title="點選後，新增條件會加入此組">第 ${gi + 1} 組${state.activeGroupId === g.id ? '（加入目標）' : ''}</span>
        <div class="segmented small">
          <button data-glogic="AND" class="${g.logic === 'AND' ? 'active' : ''}">AND</button>
          <button data-glogic="OR" class="${g.logic === 'OR' ? 'active' : ''}">OR</button>
        </div>
        <span class="spacer"></span>
        ${state.groups.length > 1 ? `<button class="icon-btn" data-delgroup="${g.id}" title="刪除此組">🗑</button>` : ''}
      </div>
      ${g.conds.length ? g.conds.map(c => condHtml(g, c)).join('') : '<div class="no-cond">尚無條件，從下方「加入條件」點選。</div>'}
    </div>`).join('');
  // events
  $$('#groupsBox [data-activate]').forEach(el => el.addEventListener('click', () => {
    state.activeGroupId = el.dataset.activate; renderGroups();
  }));
  $$('#groupsBox [data-glogic]').forEach(btn => btn.addEventListener('click', () => {
    const g = state.groups.find(x => x.id === btn.closest('.group-box').dataset.group);
    g.logic = btn.dataset.glogic; renderGroups(); applyFilters();
  }));
  $$('#groupsBox [data-delgroup]').forEach(btn => btn.addEventListener('click', () => {
    state.groups = state.groups.filter(g => g.id !== btn.dataset.delgroup);
    if (!state.groups.find(g => g.id === state.activeGroupId)) state.activeGroupId = state.groups[0].id;
    renderGroups(); renderCatalog(); applyFilters();
  }));
  $$('#groupsBox .cond').forEach(el => bindCondEvents(el));
}
function condHtml(group, cond) {
  const f = FIELD_MAP[cond.field];
  const canPeriod = !!f.param;
  const ops = OPS.filter(o => f.crossable || !o.v.startsWith('cross'));
  return `<div class="cond" data-group="${group.id}" data-cond="${cond.id}">
    <div class="cond-head">
      <span class="cond-label">${f.label}</span>
      <span class="cond-summary">${condSummary(cond)}</span>
      <button class="icon-btn" data-toggle title="展開／收起細項">${cond.expanded ? '▾' : '▸'}</button>
      <button class="icon-btn" data-remove title="移除條件">✕</button>
    </div>
    ${cond.expanded ? `<div class="cond-body">
      <label>週期
        <select data-k="period" ${canPeriod ? '' : 'disabled title="快照標準參數僅日線"'}>
          <option value="D" ${cond.period === 'D' ? 'selected' : ''}>日</option>
          <option value="W" ${cond.period === 'W' ? 'selected' : ''}>周</option>
          <option value="M" ${cond.period === 'M' ? 'selected' : ''}>月</option>
        </select></label>
      ${f.param && f.param !== 'streak' ? `<label>天數參數
        <input type="number" data-k="param" value="${cond.param}" min="2" max="250" step="1"></label>` : ''}
      <label>關係
        <select data-k="op">${ops.map(o => `<option value="${o.v}" ${cond.op === o.v ? 'selected' : ''}>${o.t}</option>`).join('')}</select></label>
      <label>${cond.op === 'between' ? '下限' : '門檻'}
        <input type="number" data-k="v" value="${cond.v}" step="any"></label>
      ${cond.op === 'between' ? `<label>上限
        <input type="number" data-k="v2" value="${cond.v2}" step="any"></label>` : ''}
      <label>移到分組
        <select data-k="move">${state.groups.map((g, i) =>
          `<option value="${g.id}" ${g.id === group.id ? 'selected' : ''}>第 ${i + 1} 組</option>`).join('')}</select></label>
    </div>` : ''}
  </div>`;
}
function findCond(groupId, condId) {
  const g = state.groups.find(x => x.id === groupId);
  return { g, c: g ? g.conds.find(x => x.id === condId) : null };
}
function bindCondEvents(el) {
  const { g, c } = findCond(el.dataset.group, el.dataset.cond);
  if (!g || !c) return;
  $('.cond-head', el).addEventListener('click', e => {
    if (e.target.closest('[data-remove]')) return;
    c.expanded = !c.expanded; renderGroups();
  });
  $('[data-remove]', el).addEventListener('click', () => {
    g.conds = g.conds.filter(x => x.id !== c.id);
    renderGroups(); renderCatalog(); applyFilters();
  });
  $$('[data-k]', el).forEach(input => input.addEventListener('change', () => {
    const k = input.dataset.k;
    if (k === 'move') {
      const target = state.groups.find(x => x.id === input.value);
      if (target && target !== g) { g.conds = g.conds.filter(x => x.id !== c.id); target.conds.push(c); }
    } else if (k === 'op' || k === 'period') c[k] = input.value;
    else c[k] = parseFloat(input.value);
    if (k === 'param') c.param = clamp(Math.round(c.param) || 14, 2, 250);
    renderGroups(); applyFilters();
  }));
}
function renderCatalog() {
  const cats = [...new Set(FIELDS.map(f => f.cat))];
  const added = new Set(state.groups.flatMap(g => g.conds.map(c => c.field)));
  $('#catalogBox').innerHTML = cats.map(cat => `
    <div class="catalog-cat">
      <button data-cat="${cat}">${cat} ▾</button>
      <div class="catalog-items" data-items="${cat}">
        ${FIELDS.filter(f => f.cat === cat).map(f =>
          `<button data-add="${f.key}" class="${added.has(f.key) ? 'added' : ''}">＋ ${f.label}</button>`).join('')}
      </div>
    </div>`).join('');
  $$('#catalogBox [data-cat]').forEach(btn => btn.addEventListener('click', () => {
    const items = $(`#catalogBox [data-items="${btn.dataset.cat}"]`);
    items.hidden = !items.hidden;
  }));
  $$('#catalogBox [data-add]').forEach(btn => btn.addEventListener('click', () => {
    const g = state.groups.find(x => x.id === state.activeGroupId) || state.groups[0];
    const cond = makeCond(btn.dataset.add, { expanded: true });
    g.conds.push(cond);
    renderGroups(); renderCatalog(); applyFilters();
  }));
}

/* ---------------- 大K線 ---------------- */
let chartState = { bars: [], label: '', note: '', hover: -1, compare: null };
function workerUrl() {
  const q = new URLSearchParams(location.search).get('worker');
  return (q || window.SCREENER_WORKER_URL || '').replace(/\/$/, '');
}
async function fetchHistory(symbol) {
  if (state.historyCache.has(symbol)) return state.historyCache.get(symbol);
  let bars = null, synth = false;
  try {
    const r = await fetch(`data/history/${encodeURIComponent(symbol)}.json`);
    if (!r.ok) throw new Error(r.status);
    const j = await r.json();
    bars = j.bars;
  } catch (e) {
    const sym = state.bySymbol.get(symbol);
    if (sym && sym.closes && sym.closes.length) { bars = synthBars(sym); synth = true; }
  }
  const out = { bars: bars || [], synth };
  state.historyCache.set(symbol, out);
  return out;
}
function synthBars(sym) {
  const bars = [], closes = sym.closes, vols = sym.volumes || [];
  const day = new Date(); day.setDate(day.getDate() - closes.length);
  closes.forEach((c, i) => {
    do { day.setDate(day.getDate() + 1); } while (day.getDay() === 0 || day.getDay() === 6);
    const o = i ? closes[i - 1] : c;
    bars.push([day.toISOString().slice(0, 10), o,
      +(Math.max(o, c) * 1.004).toFixed(2), +(Math.min(o, c) * 0.996).toFixed(2), c,
      vols[vols.length - closes.length + i] || sym.volume || 0]);
  });
  return bars;
}
function aggregateBars(bars, tf) {
  if (tf === 'D') return bars;
  const keyOf = d => {
    const dt = new Date(d + 'T00:00:00');
    if (tf === 'M') return d.slice(0, 7);
    const onejan = new Date(dt.getFullYear(), 0, 1);
    const week = Math.ceil((((dt - onejan) / 864e5) + onejan.getDay() + 1) / 7);
    return dt.getFullYear() + '-W' + week;
  };
  const out = [];
  for (const b of bars) {
    const k = keyOf(String(b[0]).slice(0, 10));
    const last = out[out.length - 1];
    if (last && last._k === k) {
      last[2] = Math.max(last[2], b[2]); last[3] = Math.min(last[3], b[3]);
      last[4] = b[4]; last[5] += b[5] || 0; last[0] = b[0];
    } else out.push(Object.assign([b[0], b[1], b[2], b[3], b[4], b[5] || 0], { _k: k }));
  }
  return out;
}
async function openChart(symbol) {
  state.selected = symbol;
  setView('chart');
  await loadChart();
}
async function loadChart() {
  const symbol = state.selected;
  if (!symbol) return;
  const sym = state.bySymbol.get(symbol);
  $('#chartHeader').innerHTML = sym ? `
    <span class="big-sym">${sym.symbol}</span>
    <span>${sym.name || ''}</span>
    <span class="big-price ${dirClass(sym.change_pct)}">${fmt(sym.price)} ${fmtPct(sym.change_pct)}</span>
    <span class="meta">${sym.exchange || ''} · ${sym.sector || ''} · 市值 ${fmtCap(sym.market_cap)} · PE ${fmt(sym.pe, 1)} · 量比 ${fmt(sym.vol_ratio20)} · RSI ${fmt(sym.rsi14, 0)}</span>
    <button class="star ${state.favorites.has(symbol) ? 'on' : ''}" id="chartStar">${state.favorites.has(symbol) ? '★' : '☆'}</button>`
    : `<span class="big-sym">${symbol}</span>`;
  const star = $('#chartStar');
  if (star) star.addEventListener('click', () => { toggleFav(symbol); loadChart(); });
  $('#chartMsg').hidden = true;
  const tf = state.chartTf;
  if (['5', '15', '60'].includes(tf)) {
    const url = workerUrl();
    if (!url) {
      chartState = { bars: [], label: '', hover: -1, compare: null,
        note: '分鐘K 需要 Cloudflare Worker 代理（尚未設定 SCREENER_WORKER_URL）。Massive 免費方案為盤後資料，分鐘K 無法直接由靜態網站取得。' };
      drawBigChart(); return;
    }
    try {
      const r = await fetch(`${url}/bars?symbol=${encodeURIComponent(symbol)}&interval=${tf}`);
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      chartState = { bars: j.bars || [], label: tf + '分K', hover: -1, compare: null,
        note: j.bars && j.bars.length ? '分鐘K 經 Worker 代理取得（資料可能延遲）。' : 'Worker 未回傳分鐘K資料。' };
    } catch (e) {
      chartState = { bars: [], label: '', hover: -1, compare: null,
        note: '分鐘K載入失敗（Worker 無回應或資料源限制）。Massive 免費方案為盤後資料。' };
    }
    drawBigChart(); return;
  }
  const { bars, synth } = await fetchHistory(symbol);
  let agg = aggregateBars(bars, tf);
  if (state.chartRange > 0) agg = agg.slice(-state.chartRange);
  let compare = null;
  const cmpSym = $('#compareSel').value;
  if (cmpSym && cmpSym !== symbol) {
    const ch = await fetchHistory(cmpSym);
    let cb = aggregateBars(ch.bars, tf);
    if (state.chartRange > 0) cb = cb.slice(-state.chartRange);
    compare = { symbol: cmpSym, bars: cb };
  }
  chartState = { bars: agg, label: tf === 'D' ? '日K' : tf === 'W' ? '周K' : '月K',
    hover: -1, compare,
    note: synth ? '歷史K線檔不存在，以下由近300日收盤價合成示意（開高低為推估），接真實資料後自動改用真實 OHLC。'
      : `共 ${agg.length} 根${tf === 'D' ? '日' : tf === 'W' ? '周' : '月'}K。` };
  drawBigChart();
}
function smaSeries(arr, n) {
  const out = new Array(arr.length).fill(null); let s = 0;
  for (let i = 0; i < arr.length; i++) {
    s += arr[i]; if (i >= n) s -= arr[i - n];
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}
function rsiSeries(closes, n) {
  const out = new Array(closes.length).fill(null);
  for (let i = n; i < closes.length; i++) out[i] = rsiLast(closes.slice(0, i + 1), n);
  return out;
}
function macdSeries(closes) {
  const e12 = emaSeries(closes, 12), e26 = emaSeries(closes, 26);
  const dif = closes.map((_, i) => isNum(e12[i]) && isNum(e26[i]) ? e12[i] - e26[i] : null);
  const difVals = dif.filter(isNum);
  const sigVals = emaSeries(difVals, 9);
  const signal = new Array(closes.length).fill(null), hist = new Array(closes.length).fill(null);
  let j = 0;
  dif.forEach((v, i) => {
    if (isNum(v)) { if (isNum(sigVals[j])) { signal[i] = sigVals[j]; hist[i] = v - sigVals[j]; } j++; }
  });
  return { dif, signal, hist };
}
function drawBigChart() {
  const canvas = $('#bigChart'), wrap = $('#chartWrap'), msg = $('#chartMsg');
  $('#chartNote').textContent = chartState.note || '';
  const bars = chartState.bars;
  if (!bars || bars.length < 2) {
    msg.hidden = false;
    msg.textContent = chartState.note || '尚無圖表資料，請先從清單點選一檔股票。';
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }
  msg.hidden = true;
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (!W || !H) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  const up = cssVar('--up'), down = cssVar('--down'), muted = cssVar('--muted'),
    line = cssVar('--line'), text = cssVar('--text');
  const padL = 6, padR = 58, plotW = W - padL - padR;
  const showVol = $('#indVol').checked, showMacd = $('#indMACD').checked, showRsi = $('#indRSI').checked;
  const subCount = (showVol ? 1 : 0) + (showMacd ? 1 : 0) + (showRsi ? 1 : 0);
  const mainH = H * (subCount ? 0.58 : 0.92);
  const subH = subCount ? (H - mainH - 18) / subCount : 0;
  const closes = bars.map(b => b[4]);
  let hi = Math.max(...bars.map(b => b[2])), lo = Math.min(...bars.map(b => b[3]));
  const pad = (hi - lo) * 0.06 || 1; hi += pad; lo -= pad;
  const x = i => padL + (i + 0.5) / bars.length * plotW;
  const bw = Math.max(1, plotW / bars.length * 0.65);
  const yMain = v => 8 + (hi - v) / (hi - lo) * (mainH - 16);
  ctx.font = '11px sans-serif';
  // grid + price labels
  ctx.strokeStyle = line; ctx.fillStyle = muted; ctx.lineWidth = 0.5;
  for (let g = 0; g <= 4; g++) {
    const v = lo + (hi - lo) * g / 4, y = yMain(v);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
    ctx.fillText(fmt(v, v < 10 ? 2 : 1), padL + plotW + 5, y + 3);
  }
  // candles
  bars.forEach((b, i) => {
    const c = b[4] >= b[1] ? up : down;
    ctx.strokeStyle = c; ctx.fillStyle = c;
    ctx.beginPath(); ctx.moveTo(x(i), yMain(b[2])); ctx.lineTo(x(i), yMain(b[3])); ctx.stroke();
    const yO = yMain(b[1]), yC = yMain(b[4]);
    ctx.fillRect(x(i) - bw / 2, Math.min(yO, yC), bw, Math.max(1, Math.abs(yC - yO)));
  });
  const drawLine = (series, color, yFn) => {
    ctx.strokeStyle = color; ctx.lineWidth = 1.3; ctx.beginPath(); let started = false;
    series.forEach((v, i) => {
      if (!isNum(v)) return;
      const px = x(i), py = yFn(v);
      started ? ctx.lineTo(px, py) : ctx.moveTo(px, py); started = true;
    });
    ctx.stroke();
  };
  if ($('#indMA').checked) {
    const colors = { 5: '#f0b84a', 20: '#4aa3f0', 60: '#b44af0', 120: '#4af0c8', 200: '#f04a7a' };
    [5, 20, 60, 120, 200].forEach(n => {
      if (bars.length > n) drawLine(smaSeries(closes, n), colors[n], yMain);
    });
    ctx.fillStyle = muted;
    ctx.fillText('MA5/20/60/120/200', padL + 4, 16);
  }
  if ($('#indBB').checked && bars.length > 20) {
    const mid = smaSeries(closes, 20), upper = [], lower = [];
    closes.forEach((_, i) => {
      if (i < 19) { upper.push(null); lower.push(null); return; }
      const win = closes.slice(i - 19, i + 1), m = mid[i];
      const sd = Math.sqrt(win.reduce((a, v) => a + (v - m) ** 2, 0) / 20);
      upper.push(m + 2 * sd); lower.push(m - 2 * sd);
    });
    drawLine(upper, muted, yMain); drawLine(lower, muted, yMain); drawLine(mid, muted, yMain);
  }
  if (chartState.compare && chartState.compare.bars.length > 1) {
    const cbAll = chartState.compare.bars;
    const cb = cbAll.slice(-bars.length), base = cb[0][4], baseMain = closes[closes.length - cb.length];
    const norm = cb.map(b => baseMain * b[4] / base);
    // 對齊尾端（兩者期間相同時長度接近）
    const offset = bars.length - norm.length;
    ctx.strokeStyle = '#f0b84a'; ctx.lineWidth = 1.6; ctx.setLineDash([5, 4]); ctx.beginPath();
    norm.forEach((v, i) => {
      const px = x(i + offset), py = yMain(clamp(v, lo, hi));
      i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
    });
    ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = '#f0b84a';
    ctx.fillText(chartState.compare.symbol + ' 比較（正規化）', padL + 120, 16);
  }
  // sub panels
  let subY = mainH + 6;
  const subPanel = (label, drawFn) => {
    ctx.strokeStyle = line; ctx.strokeRect(padL, subY, plotW, subH - 4);
    ctx.fillStyle = muted; ctx.fillText(label, padL + 4, subY + 13);
    drawFn(subY, subH - 4);
    subY += subH;
  };
  if (showVol) subPanel('成交量', (top, h) => {
    const maxV = Math.max(...bars.map(b => b[5] || 0)) || 1;
    bars.forEach((b, i) => {
      ctx.fillStyle = b[4] >= b[1] ? up : down;
      const vh = (b[5] || 0) / maxV * (h - 16);
      ctx.fillRect(x(i) - bw / 2, top + h - vh, bw, vh);
    });
  });
  if (showMacd) subPanel('MACD', (top, h) => {
    const { dif, signal, hist } = macdSeries(closes);
    const vals = [...dif, ...signal, ...hist].filter(isNum);
    const mx = Math.max(...vals.map(Math.abs)) || 1;
    const y = v => top + h / 2 - v / mx * (h / 2 - 8);
    ctx.strokeStyle = line; ctx.beginPath(); ctx.moveTo(padL, y(0)); ctx.lineTo(padL + plotW, y(0)); ctx.stroke();
    hist.forEach((v, i) => {
      if (!isNum(v)) return;
      ctx.fillStyle = v >= 0 ? up : down;
      ctx.fillRect(x(i) - bw / 2, Math.min(y(0), y(v)), bw, Math.abs(y(v) - y(0)) || 1);
    });
    drawLine(dif, '#4aa3f0', y); drawLine(signal, '#f0b84a', y);
  });
  if (showRsi) subPanel('RSI(14)', (top, h) => {
    const y = v => top + (100 - v) / 100 * h;
    ctx.strokeStyle = line;
    [30, 70].forEach(v => { ctx.beginPath(); ctx.moveTo(padL, y(v)); ctx.lineTo(padL + plotW, y(v)); ctx.stroke(); });
    drawLine(rsiSeries(closes, 14), '#b44af0', y);
  });
  // date labels
  ctx.fillStyle = muted;
  [0, Math.floor(bars.length / 2), bars.length - 1].forEach(i => {
    ctx.fillText(String(bars[i][0]).slice(0, 16), clamp(x(i) - 30, padL, padL + plotW - 70), H - 3);
  });
  // crosshair
  if (chartState.hover >= 0 && chartState.hover < bars.length) {
    const i = chartState.hover;
    ctx.strokeStyle = muted; ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(x(i), 0); ctx.lineTo(x(i), H - 16); ctx.stroke();
    ctx.setLineDash([]);
  }
  canvas._geom = { padL, plotW, count: bars.length };
  updateOhlcReadout();
}
function updateOhlcReadout() {
  const bars = chartState.bars, el = $('#ohlcReadout');
  if (!bars.length) { el.textContent = ''; return; }
  const i = chartState.hover >= 0 ? chartState.hover : bars.length - 1;
  const b = bars[i];
  const chg = i > 0 ? (b[4] / bars[i - 1][4] - 1) * 100 : 0;
  el.innerHTML = `${chartState.label} ${String(b[0]).slice(0, 16)}　開 ${fmt(b[1])}　高 ${fmt(b[2])}　低 ${fmt(b[3])}　收 ${fmt(b[4])}　<span class="${dirClass(chg)}">${fmtPct(chg)}</span>　量 ${fmtVol(b[5])}`;
}

/* ---------------- 組合儲存 / 分享 / 匯出 ---------------- */
function serializeState() {
  return {
    groups: state.groups.map(g => ({ logic: g.logic, conds: g.conds.map(c => ({
      field: c.field, op: c.op, v: c.v, v2: c.v2, param: c.param, period: c.period })) })),
    groupLogic: state.groupLogic,
    universe: { stock: $('#uniStock').checked, etf: $('#uniEtf').checked, adr: $('#uniAdr').checked,
      exchange: $('#uniExchange').value, sector: $('#uniSector').value },
  };
}
function restoreState(data) {
  if (!data || !Array.isArray(data.groups)) return;
  state.groups = data.groups.map(g => ({ id: uid(), logic: g.logic === 'OR' ? 'OR' : 'AND',
    conds: (g.conds || []).filter(c => FIELD_MAP[c.field]).map(c => makeCond(c.field, c)) }));
  if (!state.groups.length) state.groups = [{ id: uid(), logic: 'AND', conds: [] }];
  state.groupLogic = data.groupLogic === 'OR' ? 'OR' : 'AND';
  state.activeGroupId = state.groups[0].id;
  if (data.universe) {
    $('#uniStock').checked = data.universe.stock !== false;
    $('#uniEtf').checked = !!data.universe.etf;
    $('#uniAdr').checked = data.universe.adr !== false;
    $('#uniExchange').value = data.universe.exchange || '';
    $('#uniSector').value = data.universe.sector || '';
  }
  syncGroupLogic(); renderGroups(); renderCatalog(); applyFilters();
}
function renderCombos() {
  const combos = lsGet('combos', {});
  const names = Object.keys(combos);
  $('#comboList').innerHTML = names.length ? names.map(n =>
    `<div class="combo-item"><span class="cname" data-load="${n}">${n}</span>
     <button class="icon-btn" data-del="${n}" title="刪除">🗑</button></div>`).join('')
    : '<p class="hint">尚無儲存的組合。</p>';
  $$('#comboList [data-load]').forEach(el => el.addEventListener('click', () => {
    restoreState(lsGet('combos', {})[el.dataset.load]);
    toast(`已載入組合「${el.dataset.load}」`); closeDrawerOnMobile();
  }));
  $$('#comboList [data-del]').forEach(el => el.addEventListener('click', () => {
    const combos2 = lsGet('combos', {}); delete combos2[el.dataset.del];
    lsSet('combos', combos2); renderCombos();
  }));
}
async function copyText(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg); }
  catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove(); toast(okMsg);
  }
}
function exportCsv() {
  const cols = ['symbol','name','exchange','type','sector','price','change_pct','volume','vol_ratio20',
    'market_cap','pe','div_yield','rsi14','dist_high52_pct','streak_down','streak_up'];
  const esc = v => v == null ? '' : (/[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : v);
  const csv = '﻿' + [cols.join(','), ...state.filtered.map(s => cols.map(c => esc(s[c])).join(','))].join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = 'screener-' + new Date().toISOString().slice(0, 10) + '.csv';
  a.click(); URL.revokeObjectURL(a.href);
  toast(`已匯出 ${state.filtered.length} 檔 CSV`);
}

/* ---------------- 版面 / 主題 / 抽屜 ---------------- */
function closeDrawerOnMobile() {
  if (window.innerWidth <= 860) {
    $('#rightPane').classList.remove('open');
    $('#drawerBackdrop').hidden = true;
  }
}
function initLayout() {
  const savedLeft = lsGet('leftPct', 65);
  document.documentElement.style.setProperty('--left', clamp(savedLeft, 35, 80) + '%');
  const divider = $('#divider');
  divider.addEventListener('pointerdown', e => {
    divider.classList.add('dragging');
    divider.setPointerCapture(e.pointerId);
    const move = ev => {
      const pct = clamp(ev.clientX / window.innerWidth * 100, 35, 80);
      document.documentElement.style.setProperty('--left', pct + '%');
      lsSet('leftPct', pct);
      if (state.view === 'list') renderListRows(false);
      if (state.view === 'chart') drawBigChart();
    };
    const up = () => {
      divider.classList.remove('dragging');
      divider.removeEventListener('pointermove', move);
      divider.removeEventListener('pointerup', up);
    };
    divider.addEventListener('pointermove', move);
    divider.addEventListener('pointerup', up);
  });
  const theme = lsGet('theme', 'dark'), colors = lsGet('colors', 'us');
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.colors = colors;
  syncThemeButtons();
  $('#btnTheme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next; lsSet('theme', next);
    syncThemeButtons(); renderResults(); if (state.view === 'chart') drawBigChart();
  });
  $('#btnColors').addEventListener('click', () => {
    const next = document.documentElement.dataset.colors === 'us' ? 'tw' : 'us';
    document.documentElement.dataset.colors = next; lsSet('colors', next);
    syncThemeButtons(); renderResults(); if (state.view === 'chart') drawBigChart();
  });
  $('#btnFilterDrawer').addEventListener('click', () => {
    $('#rightPane').classList.add('open'); $('#drawerBackdrop').hidden = false;
  });
  $('#btnCloseDrawer').addEventListener('click', closeDrawerOnMobile);
  $('#drawerBackdrop').addEventListener('click', closeDrawerOnMobile);
  window.addEventListener('resize', () => {
    if (state.view === 'list') renderListRows(false);
    if (state.view === 'chart') drawBigChart();
  });
}
function syncThemeButtons() {
  $('#btnTheme').textContent = document.documentElement.dataset.theme === 'dark' ? '🌙 深色' : '☀️ 淺色';
  $('#btnColors').textContent = document.documentElement.dataset.colors === 'us' ? '綠漲紅跌' : '紅漲綠跌';
}

/* ---------------- 事件綁定 ---------------- */
function initEvents() {
  $$('#viewSwitch button').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
  $('#searchBox').addEventListener('input', e => { state.search = e.target.value.trim(); applyFilters(); });
  $('#sparkRange').addEventListener('change', e => { state.sparkRange = +e.target.value; renderResults(); });
  $('#onlyFav').addEventListener('change', e => { state.onlyFav = e.target.checked; applyFilters(); });
  $('#listScroll').addEventListener('scroll', () => requestAnimationFrame(() => renderListRows(false)));
  $('#btnMoreCards').addEventListener('click', () => { state.cardsShown += 60; renderCards(); });
  $('#btnCopySymbols').addEventListener('click', () =>
    copyText(state.filtered.map(s => s.symbol).join(','), `已複製 ${state.filtered.length} 個代號`));
  $('#btnExportCsv').addEventListener('click', exportCsv);
  ['uniStock','uniEtf','uniAdr','uniExchange','uniSector'].forEach(id =>
    $('#' + id).addEventListener('change', applyFilters));
  $$('#groupLogicSwitch button').forEach(b => b.addEventListener('click', () => {
    state.groupLogic = b.dataset.gl; syncGroupLogic(); applyFilters();
  }));
  $('#btnAddGroup').addEventListener('click', () => {
    const g = { id: uid(), logic: 'AND', conds: [] };
    state.groups.push(g); state.activeGroupId = g.id;
    renderGroups(); toast('已新增分組，新條件會加入此組');
  });
  $('#btnClearAll').addEventListener('click', () => {
    state.groups = [{ id: uid(), logic: 'AND', conds: [] }];
    state.activeGroupId = state.groups[0].id; state.groupLogic = 'AND';
    syncGroupLogic(); renderGroups(); renderCatalog(); applyFilters();
  });
  $('#btnSaveCombo').addEventListener('click', () => {
    const name = $('#comboName').value.trim();
    if (!name) { toast('請先輸入組合名稱'); return; }
    const combos = lsGet('combos', {});
    combos[name] = serializeState(); lsSet('combos', combos);
    $('#comboName').value = ''; renderCombos(); toast(`已儲存組合「${name}」`);
  });
  $('#btnShare').addEventListener('click', () => {
    const encoded = btoa(unescape(encodeURIComponent(JSON.stringify(serializeState()))))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const url = location.origin + location.pathname + '?f=' + encoded;
    copyText(url, '已複製分享連結（內含目前篩選條件）');
  });
  // chart controls
  $$('#tfSwitch button').forEach(b => b.addEventListener('click', () => {
    state.chartTf = b.dataset.tf;
    $$('#tfSwitch button').forEach(x => x.classList.toggle('active', x === b));
    loadChart();
  }));
  $$('#rangeSwitch button').forEach(b => b.addEventListener('click', () => {
    state.chartRange = +b.dataset.range;
    $$('#rangeSwitch button').forEach(x => x.classList.toggle('active', x === b));
    if (!['5','15','60'].includes(state.chartTf)) loadChart();
  }));
  ['indMA','indBB','indVol','indMACD','indRSI'].forEach(id =>
    $('#' + id).addEventListener('change', drawBigChart));
  $('#compareSel').addEventListener('change', loadChart);
  $('#btnBackList').addEventListener('click', () => setView('list'));
  const canvas = $('#bigChart');
  canvas.addEventListener('mousemove', e => {
    const g = canvas._geom; if (!g) return;
    const rect = canvas.getBoundingClientRect();
    const i = Math.floor((e.clientX - rect.left - g.padL) / g.plotW * g.count);
    const next = clamp(i, 0, g.count - 1);
    if (next !== chartState.hover) { chartState.hover = next; drawBigChart(); }
  });
  canvas.addEventListener('mouseleave', () => { chartState.hover = -1; drawBigChart(); });
}

/* ---------------- 載入 ---------------- */
async function loadSnapshot() {
  let snap = null;
  try {
    const r = await fetch('data/snapshot.json');
    if (!r.ok) throw new Error(r.status);
    snap = await r.json();
    if (!snap.symbols || !snap.symbols.length) throw new Error('empty');
  } catch (e) {
    snap = demoSnapshot();
  }
  state.symbols = snap.symbols;
  state.bySymbol = new Map(snap.symbols.map(s => [s.symbol, s]));
  $('#demoBanner').hidden = !snap.demo;
  const gen = snap.generated_at ? new Date(snap.generated_at).toLocaleString('zh-TW') : '';
  $('#dataStatus').textContent =
    `${snap.demo ? '示範資料' : '資料日期 ' + (snap.data_date || '')} · 共 ${snap.symbols.length.toLocaleString()} 檔` +
    (gen ? ` · 更新 ${gen}` : '') + (snap.source ? ` · 來源 ${snap.source}` : '');
  const sectors = [...new Set(snap.symbols.map(s => s.sector).filter(Boolean))].sort();
  $('#uniSector').innerHTML = '<option value="">全部</option>' +
    sectors.map(s => `<option>${s}</option>`).join('');
}
async function init() {
  initLayout();
  initEvents();
  renderPresets();
  renderListHead();
  renderGroups();
  renderCatalog();
  renderCombos();
  await loadSnapshot();
  // URL 分享參數優先
  const f = new URLSearchParams(location.search).get('f');
  if (f) {
    try {
      const json = decodeURIComponent(escape(atob(f.replace(/-/g, '+').replace(/_/g, '/'))));
      restoreState(JSON.parse(json));
    } catch (e) { applyFilters(); }
  } else {
    applyFilters();
  }
  setView(state.view === 'chart' ? 'list' : state.view);
  requestAnimationFrame(() => renderResults());
}
document.addEventListener('DOMContentLoaded', init);
