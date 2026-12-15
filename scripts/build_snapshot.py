#!/usr/bin/env python3
"""Build site/data/snapshot.json + site/data/history/{SYMBOL}.json.

Real mode: universe (Nasdaq Trader) + cached Massive grouped daily bars
(data_cache/grouped/*.json, see massive.py) + optional SEC fundamentals /
chips. Symbols below --min-price stay in the snapshot flagged
below_min_price=true; the frontend hides them by default.

Demo mode (--demo): deterministic synthetic data, >=80 symbols including
small-cap 5-day-decline volume-spike reversal examples, for frontend work
before a Massive key exists. Top level carries demo:true. Never mix demo
output into a real deployment.

Fundamentals fetching for the full universe is opt-in (--fundamentals)
because companyfacts is one request per company; cached files are reused.
Chips (--chips) similarly opt-in and degrade to None when unavailable.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import random
import sys
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import fundamentals as fund
import indicators
import massive
import universe as universe_mod

SNAPSHOT_FIELDS = [
    "symbol", "name", "exchange", "type", "sector", "industry", "price",
    "change_pct", "volume", "vol_ratio20", "dollar_volume", "market_cap",
    "pe", "div_yield", "div_years", "rsi14", "dist_high52_pct",
    "dist_low52_pct", "ma5", "ma20", "ma60", "ma120", "ma200", "ema12",
    "ema26", "macd", "macd_signal", "macd_hist", "kd_k", "kd_d",
    "bb_pctb", "bb_width", "atr14", "adx14", "obv_trend", "vwap",
    "gap_pct", "streak_up", "streak_down", "ret5_pct", "ret20_pct",
    "vol_streak_up", "vol_streak_down", "above_ma20_days", "new_high20",
    "new_low20", "red_streak", "black_streak", "roe", "roa",
    "gross_margin", "op_margin", "net_margin", "rev_growth", "eps_growth",
    "debt_ratio", "current_ratio", "fcf", "inst_pct", "inst_change_pct",
    "insider_net_30d", "insider_net_90d", "short_pct", "days_to_cover",
    "closes", "volumes",
]


def _round(value, digits=4):
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return None
        return round(value, digits)
    return value


def build_symbol_entry(meta: dict, bars: list[dict], fundamentals: dict | None = None,
                       chips: dict | None = None, min_price: float = 5.0) -> dict:
    fundamentals = fundamentals or {}
    chips = chips or {}
    tech = indicators.compute_all(bars)
    price = float(bars[-1]["c"]) if bars else None
    prev_close = float(bars[-2]["c"]) if len(bars) >= 2 else None
    volume = float(bars[-1]["v"]) if bars else None
    shares_out = fundamentals.get("shares_out")
    eps_ttm = fundamentals.get("eps_ttm")
    entry = {field: None for field in SNAPSHOT_FIELDS}
    entry.update({
        "symbol": meta["symbol"],
        "name": meta.get("name"),
        "exchange": meta.get("exchange"),
        "type": meta.get("type", "stock"),
        "sector": meta.get("sector") or fundamentals.get("sector"),
        "industry": meta.get("industry") or fundamentals.get("industry"),
        "price": price,
        "change_pct": ((price / prev_close - 1) * 100.0
                       if price is not None and prev_close else None),
        "volume": volume,
        "dollar_volume": (price * volume
                          if price is not None and volume is not None else None),
        "market_cap": (price * shares_out
                       if price is not None and shares_out else None),
        "pe": (price / eps_ttm if price is not None and eps_ttm and eps_ttm > 0 else None),
        # Dividend history is not in the Massive free grouped feed; fields
        # stay None until a corporate-actions source is wired (documented).
        "div_yield": fundamentals.get("div_yield"),
        "div_years": fundamentals.get("div_years"),
        "closes": [round(float(b["c"]), 4) for b in bars[-300:]],
        "volumes": [float(b["v"]) for b in bars[-60:]],
        "below_min_price": bool(price is not None and price < min_price),
    })
    for key, value in tech.items():
        if key in entry:
            entry[key] = value
    for key in ("roe", "roa", "gross_margin", "op_margin", "net_margin",
                "rev_growth", "eps_growth", "debt_ratio", "current_ratio", "fcf"):
        entry[key] = fundamentals.get(key)
    for key in ("inst_pct", "inst_change_pct", "insider_net_30d",
                "insider_net_90d", "short_pct", "days_to_cover"):
        entry[key] = chips.get(key)
    return {k: _round(v) for k, v in entry.items()}


def write_outputs(snapshot: dict, histories: dict, out_dir) -> None:
    out_dir = Path(out_dir)
    (out_dir / "history").mkdir(parents=True, exist_ok=True)
    (out_dir / "snapshot.json").write_text(
        json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8")
    for symbol, bars in histories.items():
        safe = symbol.replace("/", "-")
        payload = {"symbol": symbol,
                   "bars": [[b["date"], _round(float(b["o"])), _round(float(b["h"])),
                             _round(float(b["l"])), _round(float(b["c"])),
                             float(b["v"])] for b in bars]}
        (out_dir / "history" / f"{safe}.json").write_text(
            json.dumps(payload, separators=(",", ":")), encoding="utf-8")


def build_real(args) -> dict:
    bars_by_symbol = massive.load_all_cached(args.cache_dir)
    if not bars_by_symbol:
        raise SystemExit(
            f"No cached bars under {args.cache_dir}/grouped. Run "
            "scripts/massive.py backfill first (needs MASSIVE_API_KEY), "
            "or use --demo for frontend development.")
    try:
        universe = universe_mod.fetch_universe()
    except Exception as e:  # offline: derive universe from cache
        print(f"WARNING: universe fetch failed ({e}); deriving from cache",
              file=sys.stderr)
        universe = [{"symbol": s, "name": s, "exchange": None, "type": "stock"}
                    for s in sorted(bars_by_symbol)]
    if args.limit:
        universe = universe[: args.limit]

    sec = fund.SecClient(cache_dir=Path(args.cache_dir) / "sec")
    cik_map = fund.fetch_ticker_cik_map(sec) if (args.fundamentals or args.chips) else {}
    shares_out_map: dict[str, float] = {}
    fundamentals_by_symbol: dict[str, dict] = {}
    if args.fundamentals:
        for meta in universe:
            if meta["type"] == "etf":
                continue
            info = cik_map.get(meta["symbol"].replace(".", "-")) or cik_map.get(meta["symbol"])
            if not info:
                continue
            facts = fund.fetch_companyfacts(sec, info["cik"])
            f = fund.compute_fundamentals(facts)
            sector, industry = fund.sector_industry_from_submissions(
                fund.fetch_submissions(sec, info["cik"]))
            f["sector"], f["industry"] = sector, industry
            fundamentals_by_symbol[meta["symbol"]] = f
            if f.get("shares_out"):
                shares_out_map[meta["symbol"]] = f["shares_out"]

    chips_by_symbol: dict[str, dict] = {}
    if args.chips:
        short = fund.fetch_finra_short_interest(sec, shares_out_map)
        inst = fund.fetch_13f_holdings_by_symbol(sec)
        # Insider (Form 4) fetching is per-company and can take hours for the
        # full universe; cap it so the job finishes and caches progress.
        insider_deadline = time.monotonic() + float(
            os.environ.get("CHIPS_TIME_BUDGET_SEC", "1200"))
        insider_done = 0
        for meta in universe:
            sym = meta["symbol"]
            chip: dict = {}
            if sym in short:
                chip["short_pct"] = short[sym].get("short_pct")
                chip["days_to_cover"] = short[sym].get("days_to_cover")
            if sym in inst and shares_out_map.get(sym):
                shares = inst[sym].get("shares")
                prev = inst[sym].get("prev_shares")
                if shares is not None:
                    chip["inst_pct"] = shares / shares_out_map[sym] * 100.0
                    if prev:
                        chip["inst_change_pct"] = (shares / prev - 1) * 100.0
            info = cik_map.get(sym.replace(".", "-")) or cik_map.get(sym)
            if info and meta["type"] != "etf" and time.monotonic() < insider_deadline:
                txns = fund.fetch_insider_transactions(sec, info["cik"])
                chip["insider_net_30d"] = fund.insider_net(txns, 30)
                chip["insider_net_90d"] = fund.insider_net(txns, 90)
                insider_done += 1
            if chip:
                chips_by_symbol[sym] = chip

    symbols, histories, data_date = [], {}, None
    for meta in universe:
        bars = bars_by_symbol.get(meta["symbol"]) or []
        if not bars:
            continue
        data_date = max(data_date or "", bars[-1]["date"])
        symbols.append(build_symbol_entry(
            meta, bars, fundamentals_by_symbol.get(meta["symbol"]),
            chips_by_symbol.get(meta["symbol"]), min_price=args.min_price))
        histories[meta["symbol"]] = bars
    snapshot = {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "data_date": data_date,
        "source": "massive-free+nasdaq-trader+sec-edgar+finra",
        "demo": False,
        "symbols": symbols,
    }
    # Preserve fundamentals/chips from previous snapshot on runs that
    # did not refetch them (e.g. intraday price-only updates).
    prev_path = Path(args.out_dir) / "snapshot.json"
    if prev_path.exists() and not (args.fundamentals and args.chips):
        try:
            prev = {x["symbol"]: x for x in
                    json.loads(prev_path.read_text(encoding="utf-8")).get("symbols", [])}
            carry = ("sector","industry","market_cap","pe","div_yield","div_years",
                     "roe","roa","gross_margin","op_margin","net_margin",
                     "rev_growth","eps_growth","debt_ratio","current_ratio","fcf",
                     "inst_pct","inst_change_pct","insider_net_30d",
                     "insider_net_90d","short_pct","days_to_cover")
            for entry in symbols:
                old = prev.get(entry["symbol"]) or {}
                for k in carry:
                    if entry.get(k) is None and old.get(k) is not None:
                        entry[k] = old[k]
        except Exception:
            pass
    write_outputs(snapshot, histories, args.out_dir)
    return snapshot


# ------------------------------------------------------------------- demo --

_SECTORS = ["Technology", "Healthcare", "Financials", "Energy",
            "Manufacturing", "Retail", "Services", "Transportation & Utilities"]


def _synthetic_bars(rng: random.Random, start_price: float, days=320,
                    drift=0.0004, vol=0.02, base_volume=500_000,
                    end_date=None, reversal_tail=False):
    end_date = end_date or dt.date.today()
    dates = []
    d = end_date
    while len(dates) < days:
        if d.weekday() < 5:
            dates.append(d)
        d -= dt.timedelta(days=1)
    dates.reverse()
    bars, price = [], start_price
    for i, date in enumerate(dates):
        change = rng.gauss(drift, vol)
        open_ = price
        close = max(0.5, price * (1 + change))
        high = max(open_, close) * (1 + abs(rng.gauss(0, vol / 3)))
        low = min(open_, close) * (1 - abs(rng.gauss(0, vol / 3)))
        volume = base_volume * rng.uniform(0.6, 1.4)
        bars.append({"date": date.isoformat(), "o": open_, "h": high,
                     "l": low, "c": close, "v": volume,
                     "vw": (high + low + close) / 3})
        price = close
    if reversal_tail:
        # Force: 5 consecutive down closes, last-day volume >= 2x prior avg,
        # price stays >= 5 so the reversal preset can find it.
        tail_start = bars[-6]["c"]
        price = max(tail_start, 14.0)
        bars[-6]["c"] = price
        for j in range(5):
            bar = bars[-5 + j]
            bar["o"] = price
            price = price * (1 - rng.uniform(0.015, 0.035))
            bar["c"] = price
            bar["h"] = bar["o"] * 1.004
            bar["l"] = price * 0.996
            bar["vw"] = price
            bar["v"] = base_volume * (1.1 if j < 4 else 2.6)
    return bars


def build_demo(args) -> dict:
    rng = random.Random(20261215)
    symbols, histories = [], {}
    # Explicit reversal examples first (small cap, 5 down days, volume spike).
    for idx in range(6):
        sym = f"REV{idx + 1}"
        bars = _synthetic_bars(rng, 16 + idx * 2, base_volume=900_000,
                               reversal_tail=True)
        price = bars[-1]["c"]
        shares_out = (400_000_000 + idx * 250_000_000) / price  # $0.4B-$1.65B cap
        meta = {"symbol": sym, "name": f"Demo Reversal Smallcap {idx + 1}",
                "exchange": "NASDAQ", "type": "stock",
                "sector": _SECTORS[idx % len(_SECTORS)], "industry": "Demo Industry"}
        f = {"shares_out": shares_out, "eps_ttm": round(rng.uniform(0.2, 1.5), 2),
             "roe": rng.uniform(-5, 25), "roa": rng.uniform(-2, 12),
             "gross_margin": rng.uniform(20, 65), "op_margin": rng.uniform(-5, 30),
             "net_margin": rng.uniform(-8, 25), "rev_growth": rng.uniform(-10, 45),
             "eps_growth": rng.uniform(-30, 80), "debt_ratio": rng.uniform(0.2, 0.8),
             "current_ratio": rng.uniform(0.8, 3.0),
             "fcf": rng.uniform(-5e7, 3e8),
             "div_yield": None, "div_years": None}
        chips = {"inst_pct": rng.uniform(25, 75),
                 "inst_change_pct": rng.uniform(-8, 12),
                 "insider_net_30d": rng.choice([None, 120_000, -80_000]),
                 "insider_net_90d": rng.choice([None, 300_000, -150_000]),
                 "short_pct": rng.uniform(2, 22), "days_to_cover": rng.uniform(1, 9)}
        symbols.append(build_symbol_entry(meta, bars, f, chips, min_price=args.min_price))
        histories[sym] = bars
    for idx in range(84):
        sym = f"DEMO{idx + 1:03d}"
        typ = "etf" if idx % 14 == 0 else "adr" if idx % 17 == 0 else "stock"
        bars = _synthetic_bars(
            rng, rng.uniform(6, 420), drift=rng.uniform(-0.001, 0.0015),
            vol=rng.uniform(0.008, 0.035),
            base_volume=rng.uniform(80_000, 8_000_000))
        price = bars[-1]["c"]
        market_cap = 10 ** rng.uniform(8.3, 12.3)
        meta = {"symbol": sym, "name": f"Demo Company {idx + 1}",
                "exchange": rng.choice(["NASDAQ", "NYSE", "NYSE American"]),
                "type": typ, "sector": _SECTORS[idx % len(_SECTORS)],
                "industry": "Demo Industry"}
        f = {"shares_out": market_cap / price,
             "eps_ttm": round(rng.uniform(-1, 12), 2),
             "roe": rng.uniform(-15, 45), "roa": rng.uniform(-8, 25),
             "gross_margin": rng.uniform(10, 80), "op_margin": rng.uniform(-15, 45),
             "net_margin": rng.uniform(-20, 40), "rev_growth": rng.uniform(-20, 70),
             "eps_growth": rng.uniform(-50, 120), "debt_ratio": rng.uniform(0.1, 0.9),
             "current_ratio": rng.uniform(0.5, 4.0),
             "fcf": rng.uniform(-2e8, 5e9),
             "div_yield": rng.choice([None, round(rng.uniform(0.3, 6), 2)]),
             "div_years": rng.choice([None, rng.randint(0, 30)])}
        chips = {"inst_pct": rng.uniform(10, 95),
                 "inst_change_pct": rng.uniform(-15, 20),
                 "insider_net_30d": rng.choice([None, 50_000, -200_000]),
                 "insider_net_90d": rng.choice([None, 500_000, -400_000]),
                 "short_pct": rng.uniform(0.5, 30), "days_to_cover": rng.uniform(0.5, 12)}
        symbols.append(build_symbol_entry(meta, bars, f, chips, min_price=args.min_price))
        histories[sym] = bars
    snapshot = {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "data_date": max(b[-1]["date"] for b in histories.values()),
        "source": "demo-synthetic",
        "demo": True,
        "symbols": symbols,
    }
    # Preserve fundamentals/chips from previous snapshot on runs that
    # did not refetch them (e.g. intraday price-only updates).
    prev_path = Path(args.out_dir) / "snapshot.json"
    if prev_path.exists() and not (args.fundamentals and args.chips):
        try:
            prev = {x["symbol"]: x for x in
                    json.loads(prev_path.read_text(encoding="utf-8")).get("symbols", [])}
            carry = ("sector","industry","market_cap","pe","div_yield","div_years",
                     "roe","roa","gross_margin","op_margin","net_margin",
                     "rev_growth","eps_growth","debt_ratio","current_ratio","fcf",
                     "inst_pct","inst_change_pct","insider_net_30d",
                     "insider_net_90d","short_pct","days_to_cover")
            for entry in symbols:
                old = prev.get(entry["symbol"]) or {}
                for k in carry:
                    if entry.get(k) is None and old.get(k) is not None:
                        entry[k] = old[k]
        except Exception:
            pass
    write_outputs(snapshot, histories, args.out_dir)
    return snapshot


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Build screener snapshot")
    ap.add_argument("--demo", action="store_true", help="synthetic demo data")
    ap.add_argument("--out-dir", default="site/data")
    ap.add_argument("--cache-dir", default="data_cache")
    ap.add_argument("--min-price", type=float, default=5.0)
    ap.add_argument("--limit", type=int, default=0, help="limit universe (testing)")
    ap.add_argument("--fundamentals", action="store_true",
                    help="fetch SEC fundamentals (one request per company, cached)")
    ap.add_argument("--chips", action="store_true",
                    help="fetch insider/short/13F chips where available")
    args = ap.parse_args(argv)
    snapshot = build_demo(args) if args.demo else build_real(args)
    print(f"snapshot: {len(snapshot['symbols'])} symbols, "
          f"data_date={snapshot['data_date']}, demo={snapshot['demo']} "
          f"-> {args.out_dir}/snapshot.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
