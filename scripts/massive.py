#!/usr/bin/env python3
"""Massive (formerly Polygon.io) free-plan client.

Free plan constraints assumed: end-of-day data, 2 years history, 5 calls/min.
API key is read ONLY from the MASSIVE_API_KEY environment variable and sent
as an Authorization header (never in URLs, logs, or files).

Grouped daily bars: one request returns every US ticker for one date:
  GET /v2/aggs/grouped/locale/us/market/stocks/{date}?adjusted=true

Cache layout: {cache_dir}/grouped/{YYYY-MM-DD}.json
  {"date": ..., "bars": [{symbol,date,o,h,l,c,v,vw,n}, ...]}
Existing cache files are skipped, so backfill is resumable after interruption.
Weekends/holidays return zero bars and are cached as empty to avoid refetch.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE_URL = "https://api.massive.com"
DEFAULT_MIN_INTERVAL = 12.5  # seconds; 5 calls/min with margin


class MassiveError(RuntimeError):
    pass


def require_api_key() -> str:
    key = os.environ.get("MASSIVE_API_KEY", "").strip()
    if not key:
        raise MassiveError(
            "MASSIVE_API_KEY is not set. Create a free Massive account, then "
            "set the key as an environment variable / GitHub Actions secret. "
            "Refusing to pretend data was fetched."
        )
    return key


class MassiveClient:
    def __init__(self, api_key=None, min_interval=DEFAULT_MIN_INTERVAL,
                 base_url=BASE_URL, opener=None, sleep=time.sleep,
                 clock=time.monotonic, max_retries=3):
        self.api_key = api_key if api_key is not None else require_api_key()
        if not self.api_key:
            raise MassiveError("Empty Massive API key.")
        self.min_interval = float(min_interval)
        self.base_url = base_url.rstrip("/")
        self._opener = opener or urllib.request.urlopen
        self._sleep = sleep
        self._clock = clock
        self.max_retries = max_retries
        self._last_call_at = None

    def _throttle(self):
        if self._last_call_at is not None and self.min_interval > 0:
            wait = self.min_interval - (self._clock() - self._last_call_at)
            if wait > 0:
                self._sleep(wait)
        self._last_call_at = self._clock()

    def get_json(self, path: str) -> dict:
        url = self.base_url + path
        last_err = None
        for attempt in range(self.max_retries + 1):
            self._throttle()
            req = urllib.request.Request(url, headers={
                "Authorization": f"Bearer {self.api_key}",
                "Accept": "application/json",
                "User-Agent": "us-stock-screener/1.0",
            })
            try:
                with self._opener(req, timeout=60) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                body = e.read().decode("utf-8", errors="replace")[:300] if e.fp else ""
                last_err = MassiveError(f"Massive HTTP {e.code} for {path}: {body}")
                if e.code == 429 or e.code >= 500:
                    retry_after = e.headers.get("Retry-After") if e.headers else None
                    delay = float(retry_after) if retry_after else min(60, 5 * (2 ** attempt))
                    if attempt < self.max_retries:
                        self._sleep(delay)
                        continue
                raise last_err from e
            except (urllib.error.URLError, TimeoutError) as e:
                last_err = MassiveError(f"Massive request failed for {path}: {e}")
                if attempt < self.max_retries:
                    self._sleep(min(60, 5 * (2 ** attempt)))
                    continue
                raise last_err from e
        raise last_err  # pragma: no cover

    def grouped_daily(self, date: str) -> list[dict]:
        """All US stocks/ETFs for one date (OTC excluded by default)."""
        payload = self.get_json(
            f"/v2/aggs/grouped/locale/us/market/stocks/{date}?adjusted=true"
        )
        bars = []
        for r in payload.get("results") or []:
            try:
                bars.append({
                    "symbol": r["T"], "date": date,
                    "o": float(r["o"]), "h": float(r["h"]),
                    "l": float(r["l"]), "c": float(r["c"]),
                    "v": float(r.get("v") or 0),
                    "vw": float(r["vw"]) if r.get("vw") is not None else None,
                    "n": r.get("n"),
                })
            except (KeyError, TypeError, ValueError):
                continue
        return bars


def cache_path(cache_dir, date: str) -> Path:
    return Path(cache_dir) / "grouped" / f"{date}.json"


def load_cached(cache_dir, date: str):
    p = cache_path(cache_dir, date)
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8")).get("bars", [])
    except (json.JSONDecodeError, OSError):
        return None  # corrupt cache -> refetch


def fetch_and_cache(client: MassiveClient, cache_dir, date: str, force=False) -> list[dict]:
    if not force:
        cached = load_cached(cache_dir, date)
        if cached is not None:
            return cached
    bars = client.grouped_daily(date)
    p = cache_path(cache_dir, date)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps({"date": date, "bars": bars}), encoding="utf-8")
    tmp.replace(p)
    return bars


def _date_range(end: dt.date, calendar_days: int):
    for offset in range(calendar_days - 1, -1, -1):
        d = end - dt.timedelta(days=offset)
        if d.weekday() < 5:  # skip Sat/Sun; holidays cache as empty
            yield d.isoformat()


def backfill(client, cache_dir, calendar_days=730, end=None, force=False, log=print):
    """Fetch grouped daily bars for the past N calendar days (~2 years)."""
    end = end or dt.date.today()
    fetched = skipped = empty = 0
    for date in _date_range(end, calendar_days):
        if not force and load_cached(cache_dir, date) is not None:
            skipped += 1
            continue
        try:
            bars = fetch_and_cache(client, cache_dir, date, force=force)
        except MassiveError as e:
            # Free plan: today's data is NOT_AUTHORIZED until end of day.
            # Skip that date (do not cache) and continue with what we have.
            if "NOT_AUTHORIZED" in str(e) or "before end of day" in str(e):
                log(f"[backfill] {date}: skipped (not yet available on free plan)")
                continue
            raise
        fetched += 1
        if not bars:
            empty += 1
        log(f"[backfill] {date}: {len(bars)} bars")
    log(f"[backfill] done fetched={fetched} skipped_cached={skipped} empty={empty}")
    return {"fetched": fetched, "skipped": skipped, "empty": empty}


def incremental(client, cache_dir, calendar_days=7, end=None, force=False, log=print):
    """Fetch only the most recent N calendar days (daily pipeline use)."""
    return backfill(client, cache_dir, calendar_days=calendar_days, end=end, force=force, log=log)


def load_all_cached(cache_dir) -> dict:
    """{symbol: [bars oldest->newest]} from every cached grouped file."""
    by_symbol: dict[str, list[dict]] = {}
    grouped_dir = Path(cache_dir) / "grouped"
    if not grouped_dir.exists():
        return by_symbol
    for p in sorted(grouped_dir.glob("*.json")):
        try:
            payload = json.loads(p.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        for bar in payload.get("bars", []):
            by_symbol.setdefault(bar["symbol"], []).append(bar)
    for bars in by_symbol.values():
        bars.sort(key=lambda b: b["date"])
    return by_symbol


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Massive grouped daily bars fetcher")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name, default_days in (("backfill", 730), ("incremental", 7)):
        sp = sub.add_parser(name)
        sp.add_argument("--days", type=int, default=default_days,
                        help="calendar days to cover")
        sp.add_argument("--end", help="end date YYYY-MM-DD (default today)")
        sp.add_argument("--cache-dir", default="data_cache")
        sp.add_argument("--interval", type=float, default=DEFAULT_MIN_INTERVAL,
                        help="min seconds between API calls (free plan: >=12)")
        sp.add_argument("--force", action="store_true", help="ignore cache")
    args = ap.parse_args(argv)
    try:
        client = MassiveClient(min_interval=args.interval)
    except MassiveError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 2
    end = dt.date.fromisoformat(args.end) if args.end else None
    fn = backfill if args.cmd == "backfill" else incremental
    try:
        fn(client, args.cache_dir, calendar_days=args.days, end=end, force=args.force)
    except MassiveError as e:
        print(f"ERROR: {e}\nCache is resumable; rerun to continue.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
