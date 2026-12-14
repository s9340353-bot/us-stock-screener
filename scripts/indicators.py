#!/usr/bin/env python3
"""Technical indicators from daily bars. Pure stdlib, no I/O.

Bars: list of dicts with keys date,o,h,l,c,v (vw optional), oldest first.
All functions return None when there is not enough history.

Conventions (documented for the frontend / acceptance checks):
- vol_ratio20: today's volume / average of the prior 20 sessions (excl. today)
- bb_width: (upper-lower)/middle * 100 (percent)
- obv_trend: (OBV - OBV 20 sessions ago) / (20 * avg volume 20), roughly -1..1
- dist_high52_pct: (price/52w high - 1) * 100  (<= 0)
- dist_low52_pct:  (price/52w low  - 1) * 100  (>= 0)
- new_high20/new_low20: today's high/low exceeds the prior 20 sessions
- vwap: last bar's vw if the data source provides it, else None
  (true intraday VWAP needs minute bars; daily vw is the day's VWAP)
"""
from __future__ import annotations

import math


def _closes(bars):
    return [float(b["c"]) for b in bars]


def sma(values, n):
    if n <= 0 or len(values) < n:
        return None
    return sum(values[-n:]) / n


def ema_series(values, n):
    """EMA series seeded with SMA of first n values; None before seed."""
    if len(values) < n:
        return [None] * len(values)
    k = 2.0 / (n + 1)
    out = [None] * len(values)
    prev = sum(values[:n]) / n
    out[n - 1] = prev
    for i in range(n, len(values)):
        prev = values[i] * k + prev * (1 - k)
        out[i] = prev
    return out


def ema(values, n):
    s = ema_series(values, n)
    return s[-1] if s else None


def rsi(closes, n=14):
    """Wilder RSI."""
    if len(closes) < n + 1:
        return None
    gains, losses = [], []
    for i in range(1, len(closes)):
        d = closes[i] - closes[i - 1]
        gains.append(max(d, 0.0))
        losses.append(max(-d, 0.0))
    avg_gain = sum(gains[:n]) / n
    avg_loss = sum(losses[:n]) / n
    for i in range(n, len(gains)):
        avg_gain = (avg_gain * (n - 1) + gains[i]) / n
        avg_loss = (avg_loss * (n - 1) + losses[i]) / n
    if avg_loss == 0:
        return 100.0 if avg_gain > 0 else 50.0
    rs = avg_gain / avg_loss
    return 100.0 - 100.0 / (1.0 + rs)


def macd(closes, fast=12, slow=26, signal=9):
    if len(closes) < slow:
        return None, None, None
    ef = ema_series(closes, fast)
    es = ema_series(closes, slow)
    line = [None if (a is None or b is None) else a - b for a, b in zip(ef, es)]
    vals = [x for x in line if x is not None]
    if not vals:
        return None, None, None
    sig_series = ema_series(vals, signal)
    sig = sig_series[-1]
    cur = vals[-1]
    hist = None if sig is None else cur - sig
    return cur, sig, hist


def kd(bars, n=9):
    """Stochastic KD, K/D smoothed 1/3 starting at 50."""
    if len(bars) < n:
        return None, None
    k = d = 50.0
    for i in range(n - 1, len(bars)):
        window = bars[i - n + 1: i + 1]
        hi = max(float(b["h"]) for b in window)
        lo = min(float(b["l"]) for b in window)
        rsv = 50.0 if hi == lo else (float(bars[i]["c"]) - lo) / (hi - lo) * 100.0
        k = k * 2 / 3 + rsv / 3
        d = d * 2 / 3 + k / 3
    return k, d


def bollinger(closes, n=20, mult=2.0):
    if len(closes) < n:
        return None, None
    window = closes[-n:]
    mid = sum(window) / n
    var = sum((x - mid) ** 2 for x in window) / n
    sd = math.sqrt(var)
    upper, lower = mid + mult * sd, mid - mult * sd
    pctb = None if upper == lower else (closes[-1] - lower) / (upper - lower)
    width = None if mid == 0 else (upper - lower) / mid * 100.0
    return pctb, width


def _true_ranges(bars):
    trs = []
    for i, b in enumerate(bars):
        h, l = float(b["h"]), float(b["l"])
        if i == 0:
            trs.append(h - l)
        else:
            pc = float(bars[i - 1]["c"])
            trs.append(max(h - l, abs(h - pc), abs(l - pc)))
    return trs


def atr(bars, n=14):
    """Wilder ATR."""
    if len(bars) < n + 1:
        return None
    trs = _true_ranges(bars)
    val = sum(trs[1: n + 1]) / n
    for tr in trs[n + 1:]:
        val = (val * (n - 1) + tr) / n
    return val


def adx(bars, n=14):
    """Wilder ADX."""
    if len(bars) < 2 * n + 1:
        return None
    trs, plus_dm, minus_dm = [], [], []
    for i in range(1, len(bars)):
        h, l = float(bars[i]["h"]), float(bars[i]["l"])
        ph, pl, pc = float(bars[i - 1]["h"]), float(bars[i - 1]["l"]), float(bars[i - 1]["c"])
        up, down = h - ph, pl - l
        plus_dm.append(up if (up > down and up > 0) else 0.0)
        minus_dm.append(down if (down > up and down > 0) else 0.0)
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))

    def wilder_sum(series):
        val = sum(series[:n])
        out = [val]
        for x in series[n:]:
            val = val - val / n + x
            out.append(val)
        return out

    tr_s, p_s, m_s = wilder_sum(trs), wilder_sum(plus_dm), wilder_sum(minus_dm)
    dxs = []
    for tr, p, m in zip(tr_s, p_s, m_s):
        if tr == 0:
            dxs.append(0.0)
            continue
        pdi, mdi = 100 * p / tr, 100 * m / tr
        dxs.append(0.0 if (pdi + mdi) == 0 else 100 * abs(pdi - mdi) / (pdi + mdi))
    if len(dxs) < n:
        return None
    val = sum(dxs[:n]) / n
    for dx in dxs[n:]:
        val = (val * (n - 1) + dx) / n
    return val


def obv_trend(bars, n=20):
    if len(bars) < n + 1:
        return None
    obv = [0.0]
    for i in range(1, len(bars)):
        c, pc, v = float(bars[i]["c"]), float(bars[i - 1]["c"]), float(bars[i]["v"])
        obv.append(obv[-1] + (v if c > pc else -v if c < pc else 0.0))
    avg_vol = sum(float(b["v"]) for b in bars[-n:]) / n
    if avg_vol == 0:
        return None
    return (obv[-1] - obv[-1 - n]) / (n * avg_vol)


def _streak(flags):
    """Consecutive True ending at the last element."""
    count = 0
    for f in reversed(flags):
        if f:
            count += 1
        else:
            break
    return count


def compute_all(bars) -> dict:
    """All snapshot technical fields from daily bars (oldest first)."""
    out = {k: None for k in (
        "ma5", "ma20", "ma60", "ma120", "ma200", "ema12", "ema26", "rsi14",
        "macd", "macd_signal", "macd_hist", "kd_k", "kd_d", "bb_pctb",
        "bb_width", "atr14", "adx14", "obv_trend", "vwap", "gap_pct",
        "vol_ratio20", "dist_high52_pct", "dist_low52_pct",
        "ret5_pct", "ret20_pct",
    )}
    out.update({
        "streak_up": 0, "streak_down": 0, "vol_streak_up": 0,
        "vol_streak_down": 0, "above_ma20_days": 0,
        "new_high20": False, "new_low20": False,
        "red_streak": 0, "black_streak": 0,
    })
    if not bars:
        return out
    closes = _closes(bars)
    vols = [float(b["v"]) for b in bars]
    price = closes[-1]

    for n in (5, 20, 60, 120, 200):
        out[f"ma{n}"] = sma(closes, n)
    out["ema12"] = ema(closes, 12)
    out["ema26"] = ema(closes, 26)
    out["rsi14"] = rsi(closes, 14)
    out["macd"], out["macd_signal"], out["macd_hist"] = macd(closes)
    out["kd_k"], out["kd_d"] = kd(bars, 9)
    out["bb_pctb"], out["bb_width"] = bollinger(closes, 20)
    out["atr14"] = atr(bars, 14)
    out["adx14"] = adx(bars, 14)
    out["obv_trend"] = obv_trend(bars, 20)
    vw = bars[-1].get("vw")
    out["vwap"] = float(vw) if vw is not None else None

    if len(bars) >= 2 and closes[-2] != 0:
        out["gap_pct"] = (float(bars[-1]["o"]) - closes[-2]) / closes[-2] * 100.0
    if len(vols) >= 21:
        prior_avg = sum(vols[-21:-1]) / 20
        out["vol_ratio20"] = vols[-1] / prior_avg if prior_avg else None
    window52 = bars[-252:]
    hi52 = max(float(b["h"]) for b in window52)
    lo52 = min(float(b["l"]) for b in window52)
    if hi52:
        out["dist_high52_pct"] = (price / hi52 - 1) * 100.0
    if lo52:
        out["dist_low52_pct"] = (price / lo52 - 1) * 100.0
    for n, key in ((5, "ret5_pct"), (20, "ret20_pct")):
        if len(closes) > n and closes[-1 - n] != 0:
            out[key] = (price / closes[-1 - n] - 1) * 100.0

    up = [closes[i] > closes[i - 1] for i in range(1, len(closes))]
    down = [closes[i] < closes[i - 1] for i in range(1, len(closes))]
    out["streak_up"] = _streak(up)
    out["streak_down"] = _streak(down)
    out["vol_streak_up"] = _streak([vols[i] > vols[i - 1] for i in range(1, len(vols))])
    out["vol_streak_down"] = _streak([vols[i] < vols[i - 1] for i in range(1, len(vols))])
    out["red_streak"] = _streak([float(b["c"]) > float(b["o"]) for b in bars])
    out["black_streak"] = _streak([float(b["c"]) < float(b["o"]) for b in bars])

    if len(closes) >= 20:
        above = []
        for i in range(19, len(closes)):
            above.append(closes[i] > sum(closes[i - 19: i + 1]) / 20)
        out["above_ma20_days"] = _streak(above)
    if len(bars) >= 21:
        out["new_high20"] = float(bars[-1]["h"]) > max(float(b["h"]) for b in bars[-21:-1])
        out["new_low20"] = float(bars[-1]["l"]) < min(float(b["l"]) for b in bars[-21:-1])
    return out
