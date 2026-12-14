#!/usr/bin/env python3
"""US listed universe from Nasdaq Trader symbol directory (free, official).

Sources:
  https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt
  https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt

Classification: etf (ETF flag), adr (name contains ADR/ADS/American
Depositary), otherwise stock. Excluded: test issues and, by name keyword,
warrants / rights / units / preferred shares.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.request

NASDAQ_LISTED_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt"
OTHER_LISTED_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt"

EXCHANGE_MAP = {
    "N": "NYSE",
    "A": "NYSE American",
    "P": "NYSE Arca",
    "Z": "Cboe BZX",
    "V": "IEX",
}

# Name keywords for security types John did not select. Word-boundary-ish
# matching to avoid excluding e.g. "United ..." (contains "unit").
_EXCLUDE_PATTERNS = [
    r"\bwarrants?\b",
    r"\brights?\b",
    r"\bunits?\b",
    r"\bpreferred\b",
    r"\bpreference shares?\b",
    r"\bwhen issued\b",
    r"\bwhen distributed\b",
]
_EXCLUDE_RE = re.compile("|".join(_EXCLUDE_PATTERNS), re.IGNORECASE)
_ADR_RE = re.compile(r"\b(ADR|ADS)\b|american depositary", re.IGNORECASE)


def fetch_text(url: str, timeout: int = 30) -> str:
    req = urllib.request.Request(
        url, headers={"User-Agent": "us-stock-screener/1.0 (personal research)"}
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def _rows(text: str):
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if not lines:
        return []
    header = [h.strip() for h in lines[0].split("|")]
    out = []
    for ln in lines[1:]:
        if ln.lower().startswith("file creation time"):
            continue
        parts = [p.strip() for p in ln.split("|")]
        if len(parts) < len(header):
            parts += [""] * (len(header) - len(parts))
        out.append(dict(zip(header, parts)))
    return out


def classify(name: str, etf_flag: str) -> str:
    if etf_flag.upper() == "Y":
        return "etf"
    if _ADR_RE.search(name or ""):
        return "adr"
    return "stock"


def is_excluded(name: str) -> bool:
    return bool(_EXCLUDE_RE.search(name or ""))


def parse_nasdaq_listed(text: str) -> list[dict]:
    out = []
    for r in _rows(text):
        symbol = (r.get("Symbol") or "").strip()
        name = (r.get("Security Name") or "").strip()
        if not symbol or (r.get("Test Issue") or "").upper() == "Y":
            continue
        if is_excluded(name):
            continue
        out.append({
            "symbol": symbol,
            "name": name,
            "exchange": "NASDAQ",
            "type": classify(name, r.get("ETF") or ""),
        })
    return out


def parse_other_listed(text: str) -> list[dict]:
    out = []
    for r in _rows(text):
        # "NASDAQ Symbol" uses dot notation (BRK.B) matching Massive tickers;
        # "ACT Symbol" may use slashes (BRK/B).
        symbol = (r.get("NASDAQ Symbol") or r.get("ACT Symbol") or "").strip()
        name = (r.get("Security Name") or "").strip()
        if not symbol or (r.get("Test Issue") or "").upper() == "Y":
            continue
        if is_excluded(name):
            continue
        out.append({
            "symbol": symbol,
            "name": name,
            "exchange": EXCHANGE_MAP.get((r.get("Exchange") or "").strip(), "OTHER"),
            "type": classify(name, r.get("ETF") or ""),
        })
    return out


def fetch_universe() -> list[dict]:
    """Fetch and merge both directories; de-duplicate by symbol."""
    merged: dict[str, dict] = {}
    for item in parse_nasdaq_listed(fetch_text(NASDAQ_LISTED_URL)):
        merged[item["symbol"]] = item
    for item in parse_other_listed(fetch_text(OTHER_LISTED_URL)):
        merged.setdefault(item["symbol"], item)
    return sorted(merged.values(), key=lambda x: x["symbol"])


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Fetch US listed universe")
    ap.add_argument("--out", help="Write JSON to this path (default: stdout)")
    ap.add_argument("--limit", type=int, default=0)
    args = ap.parse_args(argv)
    universe = fetch_universe()
    if args.limit:
        universe = universe[: args.limit]
    payload = json.dumps(universe, ensure_ascii=False, indent=1)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(payload)
        counts: dict[str, int] = {}
        for u in universe:
            counts[u["type"]] = counts.get(u["type"], 0) + 1
        print(f"universe: {len(universe)} symbols {counts} -> {args.out}", file=sys.stderr)
    else:
        print(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
