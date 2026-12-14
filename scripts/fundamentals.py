#!/usr/bin/env python3
"""Fundamentals & chips from free official sources.

- SEC EDGAR: company_tickers.json (ticker->CIK), XBRL companyfacts
  (TTM revenue/EPS, margins, ROE/ROA, leverage, FCF, growth, shares out),
  submissions (SIC -> sector/industry), Form 4 insider transactions.
- SEC Form 13F: information-table XML parser + holdings aggregation.
  Bulk 13F dataset download is a skeleton (URL via env SEC_13F_DATASET_URL);
  parsing/aggregation interfaces are complete and unit-testable.
- FINRA short interest: parser + fetch skeleton (endpoint via env
  FINRA_SHORT_INTEREST_URL, JSON rows). FINRA publishes twice a month,
  ~7 business days after settlement date.

SEC fair-access: descriptive User-Agent required (env SEC_USER_AGENT,
e.g. "John Doe john@example.com") and <=10 req/s; we self-limit to 8/s.
Every public helper degrades to None/{} on failure so the main pipeline
never dies because one filing is missing. Missing values are None.
Forward PE is intentionally NOT provided (no free stable source; D4A).
"""
from __future__ import annotations

import datetime as dt
import json
import os
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

DEFAULT_UA = "us-stock-screener personal research contact@example.com"

CONCEPTS = {
    "revenue": ["RevenueFromContractWithCustomerExcludingAssessedTax",
                "Revenues", "SalesRevenueNet", "RevenueFromContractWithCustomerIncludingAssessedTax"],
    "gross_profit": ["GrossProfit"],
    "operating_income": ["OperatingIncomeLoss"],
    "net_income": ["NetIncomeLoss", "ProfitLoss"],
    "eps_diluted": ["EarningsPerShareDiluted"],
    "assets": ["Assets"],
    "liabilities": ["Liabilities"],
    "equity": ["StockholdersEquity",
               "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
    "assets_current": ["AssetsCurrent"],
    "liabilities_current": ["LiabilitiesCurrent"],
    "ocf": ["NetCashProvidedByUsedInOperatingActivities",
            "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"],
    "capex": ["PaymentsToAcquirePropertyPlantAndEquipment",
              "PaymentsToAcquireProductiveAssets"],
    "shares_out": ["EntityCommonStockSharesOutstanding"],
    "shares_diluted_wavg": ["WeightedAverageNumberOfDilutedSharesOutstanding"],
}


class SecClient:
    def __init__(self, user_agent=None, min_interval=0.125, cache_dir=None,
                 opener=None, sleep=time.sleep, clock=time.monotonic):
        self.user_agent = user_agent or os.environ.get("SEC_USER_AGENT") or DEFAULT_UA
        self.min_interval = min_interval
        self.cache_dir = Path(cache_dir) if cache_dir else None
        self._opener = opener or urllib.request.urlopen
        self._sleep, self._clock = sleep, clock
        self._last = None

    def _throttle(self):
        if self._last is not None:
            wait = self.min_interval - (self._clock() - self._last)
            if wait > 0:
                self._sleep(wait)
        self._last = self._clock()

    def get_bytes(self, url: str) -> bytes:
        self._throttle()
        req = urllib.request.Request(url, headers={
            "User-Agent": self.user_agent,
            "Accept-Encoding": "gzip, deflate",
            "Host": urllib.request.urlparse(url).netloc,
        })
        with self._opener(req, timeout=60) as resp:
            data = resp.read()
            if resp.headers.get("Content-Encoding") == "gzip":
                import gzip
                data = gzip.decompress(data)
            return data

    def get_json(self, url: str, cache_name: str | None = None):
        if cache_name and self.cache_dir:
            p = self.cache_dir / cache_name
            if p.exists():
                try:
                    import time as _t
                    if _t.time() - p.stat().st_mtime < 7 * 86400:
                        return json.loads(p.read_text(encoding="utf-8"))
                except (json.JSONDecodeError, OSError):
                    pass
        payload = json.loads(self.get_bytes(url).decode("utf-8"))
        if cache_name and self.cache_dir:
            p = self.cache_dir / cache_name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(json.dumps(payload), encoding="utf-8")
        return payload


def fetch_ticker_cik_map(client: SecClient) -> dict:
    """{TICKER: {"cik": "0000320193", "title": str}}"""
    try:
        raw = client.get_json("https://www.sec.gov/files/company_tickers.json",
                              cache_name="company_tickers.json")
    except Exception:
        return {}
    out = {}
    rows = raw.values() if isinstance(raw, dict) else raw
    for r in rows:
        ticker = str(r.get("ticker", "")).upper()
        if ticker:
            out[ticker] = {"cik": str(r["cik_str"]).zfill(10), "title": r.get("title", "")}
    return out


def fetch_companyfacts(client: SecClient, cik: str):
    try:
        return client.get_json(
            f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json",
            cache_name=f"companyfacts/{cik}.json")
    except Exception:
        return None


def fetch_submissions(client: SecClient, cik: str):
    try:
        return client.get_json(
            f"https://data.sec.gov/submissions/CIK{cik}.json",
            cache_name=f"submissions/{cik}.json")
    except Exception:
        return None


def _facts(facts: dict, concept_names) -> list[dict]:
    """All USD (or shares / USD-per-share) facts for the first concept found."""
    if not facts:
        return []
    for ns in ("us-gaap", "ifrs-full", "dei"):
        ns_facts = (facts.get("facts") or {}).get(ns) or {}
        for name in concept_names:
            entry = ns_facts.get(name)
            if not entry:
                continue
            units = entry.get("units") or {}
            for unit in ("USD", "shares", "USD/shares"):
                if units.get(unit):
                    return units[unit]
            for vals in units.values():
                if vals:
                    return vals
    return []


def _duration_days(f) -> int | None:
    try:
        start = dt.date.fromisoformat(f["start"])
        end = dt.date.fromisoformat(f["end"])
        return (end - start).days
    except (KeyError, ValueError):
        return None


def _quarterly_series(facts, concept_names) -> list[dict]:
    """Deduplicated quarterly duration facts, oldest -> newest.

    Keeps ~60-120 day periods; for the same period end, the latest filed wins.
    """
    by_end: dict[str, dict] = {}
    for f in _facts(facts, concept_names):
        days = _duration_days(f)
        if days is None or not (60 <= days <= 120):
            continue
        end = f.get("end")
        if not end:
            continue
        prev = by_end.get(end)
        if prev is None or str(f.get("filed", "")) >= str(prev.get("filed", "")):
            by_end[end] = f
    return [by_end[k] for k in sorted(by_end)]


def _annual_series(facts, concept_names) -> list[dict]:
    by_end: dict[str, dict] = {}
    for f in _facts(facts, concept_names):
        days = _duration_days(f)
        if days is None or not (300 <= days <= 400):
            continue
        end = f.get("end")
        if end and (end not in by_end or str(f.get("filed", "")) >= str(by_end[end].get("filed", ""))):
            by_end[end] = f
    return [by_end[k] for k in sorted(by_end)]


def _ttm(facts, concept_names):
    q = _quarterly_series(facts, concept_names)
    if len(q) >= 4:
        return sum(float(x["val"]) for x in q[-4:])
    annual = _annual_series(facts, concept_names)
    return float(annual[-1]["val"]) if annual else None


def _ttm_growth(facts, concept_names):
    q = _quarterly_series(facts, concept_names)
    if len(q) >= 8:
        cur = sum(float(x["val"]) for x in q[-4:])
        prior = sum(float(x["val"]) for x in q[-8:-4])
        if prior:
            return (cur / prior - 1) * 100.0
    annual = _annual_series(facts, concept_names)
    if len(annual) >= 2 and float(annual[-2]["val"]):
        return (float(annual[-1]["val"]) / float(annual[-2]["val"]) - 1) * 100.0
    return None


def _latest_instant(facts, concept_names):
    vals = [f for f in _facts(facts, concept_names) if f.get("end")]
    if not vals:
        return None
    vals.sort(key=lambda f: (f["end"], str(f.get("filed", ""))))
    return float(vals[-1]["val"])


def _ratio(num, den):
    if num is None or not den:
        return None
    return num / den


def compute_fundamentals(facts) -> dict:
    """Snapshot fundamental fields from a companyfacts payload (or None)."""
    out = {k: None for k in (
        "revenue_ttm", "eps_ttm", "gross_margin", "op_margin", "net_margin",
        "roe", "roa", "debt_ratio", "current_ratio", "fcf",
        "rev_growth", "eps_growth", "shares_out",
    )}
    if not facts:
        return out
    rev = _ttm(facts, CONCEPTS["revenue"])
    net = _ttm(facts, CONCEPTS["net_income"])
    out["revenue_ttm"] = rev
    out["eps_ttm"] = _ttm(facts, CONCEPTS["eps_diluted"])
    out["gross_margin"] = _ratio(_ttm(facts, CONCEPTS["gross_profit"]), rev)
    if out["gross_margin"] is not None:
        out["gross_margin"] *= 100
    out["op_margin"] = _ratio(_ttm(facts, CONCEPTS["operating_income"]), rev)
    if out["op_margin"] is not None:
        out["op_margin"] *= 100
    out["net_margin"] = _ratio(net, rev)
    if out["net_margin"] is not None:
        out["net_margin"] *= 100
    equity = _latest_instant(facts, CONCEPTS["equity"])
    assets = _latest_instant(facts, CONCEPTS["assets"])
    liabilities = _latest_instant(facts, CONCEPTS["liabilities"])
    out["roe"] = _ratio(net, equity)
    if out["roe"] is not None:
        out["roe"] *= 100
    out["roa"] = _ratio(net, assets)
    if out["roa"] is not None:
        out["roa"] *= 100
    out["debt_ratio"] = _ratio(liabilities, assets)
    out["current_ratio"] = _ratio(
        _latest_instant(facts, CONCEPTS["assets_current"]),
        _latest_instant(facts, CONCEPTS["liabilities_current"]))
    ocf = _ttm(facts, CONCEPTS["ocf"])
    capex = _ttm(facts, CONCEPTS["capex"])
    out["fcf"] = (ocf - capex) if (ocf is not None and capex is not None) else ocf
    out["rev_growth"] = _ttm_growth(facts, CONCEPTS["revenue"])
    out["eps_growth"] = _ttm_growth(facts, CONCEPTS["eps_diluted"])
    out["shares_out"] = (
        _latest_instant(facts, CONCEPTS["shares_out"])
        or _latest_instant(facts, CONCEPTS["shares_diluted_wavg"]))
    return out


_SIC_SECTORS = [
    (100, 999, "Agriculture"), (1000, 1499, "Energy & Mining"),
    (1500, 1799, "Construction"), (2000, 3999, "Manufacturing"),
    (4000, 4999, "Transportation & Utilities"), (5000, 5199, "Wholesale"),
    (5200, 5999, "Retail"), (6000, 6799, "Financials"),
    (7000, 8999, "Services"), (9000, 9999, "Public Administration"),
]


def sic_to_sector(sic) -> str | None:
    try:
        code = int(sic)
    except (TypeError, ValueError):
        return None
    # Common refinements inside broad SIC ranges.
    if 3570 <= code <= 3579 or 3660 <= code <= 3699 or 7370 <= code <= 7379:
        return "Technology"
    if 2830 <= code <= 2839 or 3840 <= code <= 3851 or 8000 <= code <= 8099:
        return "Healthcare"
    if 1300 <= code <= 1399 or 2900 <= code <= 2999:
        return "Energy"
    for lo, hi, name in _SIC_SECTORS:
        if lo <= code <= hi:
            return name
    return None


def sector_industry_from_submissions(submissions) -> tuple:
    if not submissions:
        return None, None
    return sic_to_sector(submissions.get("sic")), submissions.get("sicDescription") or None


# ---------------------------------------------------------------- Form 4 --

def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def parse_form4_xml(xml_text: str) -> list[dict]:
    """Open-market insider transactions (codes P/S) from a Form 4 document."""
    out = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return out
    for txn in root.iter():
        if _local(txn.tag) != "nonDerivativeTransaction":
            continue
        fields = {}
        for el in txn.iter():
            name = _local(el.tag)
            if name in ("transactionDate", "transactionCode", "transactionShares",
                        "transactionPricePerShare") and el.text:
                fields.setdefault(name, el.text.strip())
            if name == "value" and el.text:
                fields.setdefault("_last_value", el.text.strip())
        # SEC XML nests <value> under date/shares/price; re-walk with parents.
        values = {}
        for parent in txn.iter():
            pname = _local(parent.tag)
            for child in parent:
                if _local(child.tag) == "value" and child.text:
                    values[pname] = child.text.strip()
        code = values.get("transactionCoding") or fields.get("transactionCode")
        # transactionCode is a direct text node under transactionCoding.
        for el in txn.iter():
            if _local(el.tag) == "transactionCode" and el.text:
                code = el.text.strip()
        if code not in ("P", "S"):
            continue
        try:
            shares = float(values.get("transactionShares", "0"))
            price = float(values.get("transactionPricePerShare", "0"))
        except ValueError:
            continue
        out.append({
            "date": values.get("transactionDate"),
            "code": code,
            "shares": shares,
            "price": price,
            "value": shares * price * (1 if code == "P" else -1),
        })
    return out


def insider_net(transactions, days: int, as_of: dt.date | None = None):
    as_of = as_of or dt.date.today()
    total, seen = 0.0, False
    for t in transactions:
        try:
            d = dt.date.fromisoformat(str(t["date"])[:10])
        except (KeyError, ValueError):
            continue
        if 0 <= (as_of - d).days <= days:
            total += float(t["value"])
            seen = True
    return total if seen else None


def fetch_insider_transactions(client: SecClient, cik: str, max_filings=40) -> list[dict]:
    """Recent Form 4 open-market transactions for one CIK; [] on failure."""
    submissions = fetch_submissions(client, cik)
    if not submissions:
        return []
    recent = ((submissions.get("filings") or {}).get("recent") or {})
    forms = recent.get("form") or []
    accessions = recent.get("accessionNumber") or []
    docs = recent.get("primaryDocument") or []
    out, fetched = [], 0
    cik_int = str(int(cik))
    for form, acc, doc in zip(forms, accessions, docs):
        if form != "4" or fetched >= max_filings:
            continue
        fetched += 1
        url = (f"https://www.sec.gov/Archives/edgar/data/{cik_int}/"
               f"{acc.replace('-', '')}/{doc}")
        try:
            cache_file = None
            if client.cache_dir:
                cache_file = client.cache_dir / "form4" / f"{acc}.xml"
                if cache_file.exists():
                    xml_text = cache_file.read_text(encoding="utf-8", errors="replace")
                    out.extend(parse_form4_xml(xml_text)); continue
            xml_text = client.get_bytes(url).decode("utf-8", errors="replace")
            if cache_file:
                cache_file.parent.mkdir(parents=True, exist_ok=True)
                cache_file.write_text(xml_text, encoding="utf-8")
        except Exception:
            continue
        out.extend(parse_form4_xml(xml_text))
    return out


# ------------------------------------------------------------------ 13F --

def parse_13f_information_table(xml_text: str) -> list[dict]:
    """Holdings rows from a 13F information table XML."""
    out = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return out
    for row in root.iter():
        if _local(row.tag) != "infoTable":
            continue
        fields = {}
        for el in row.iter():
            name = _local(el.tag)
            if el.text and name in ("nameOfIssuer", "cusip", "value", "sshPrnamt",
                                    "sshPrnamtType", "putCall"):
                fields.setdefault(name, el.text.strip())
        if fields.get("putCall"):  # options are not share ownership
            continue
        try:
            shares = float(fields.get("sshPrnamt", "0"))
            value = float(fields.get("value", "0"))
        except ValueError:
            continue
        out.append({"issuer": fields.get("nameOfIssuer"), "cusip": fields.get("cusip"),
                    "shares": shares, "value": value})
    return out


def aggregate_13f_by_cusip(holdings) -> dict:
    agg: dict[str, dict] = {}
    for h in holdings:
        key = h.get("cusip") or h.get("issuer") or ""
        slot = agg.setdefault(key, {"issuer": h.get("issuer"), "cusip": h.get("cusip"),
                                    "shares": 0.0, "value": 0.0})
        slot["shares"] += float(h.get("shares") or 0)
        slot["value"] += float(h.get("value") or 0)
    return agg


def fetch_13f_holdings_by_symbol(client: SecClient) -> dict:
    """Skeleton: bulk 13F dataset ingestion.

    Set SEC_13F_DATASET_URL to a JSON mapping {SYMBOL: {shares, prev_shares}}
    produced by an offline job, or extend this to download the SEC quarterly
    Form 13F dataset zip and join CUSIP->ticker. Returns {} when unavailable
    so inst_pct fields stay None instead of breaking the build.
    """
    url = os.environ.get("SEC_13F_DATASET_URL", "").strip()
    if not url:
        return {}
    try:
        payload = client.get_json(url)
        return payload if isinstance(payload, dict) else {}
    except Exception:
        return {}


# ---------------------------------------------------------------- FINRA --

def parse_finra_short_interest(rows, shares_out_by_symbol=None) -> dict:
    """{SYMBOL: {short_pct, days_to_cover, short_interest, settlement_date}}

    Accepts FINRA-style rows with varied key spellings. short_pct needs
    shares outstanding (from SEC) because FINRA does not publish float.
    """
    shares_out_by_symbol = shares_out_by_symbol or {}
    out = {}
    for r in rows or []:
        symbol = str(r.get("symbol") or r.get("Symbol") or r.get("issueSymbol") or "").upper()
        if not symbol:
            continue
        def num(*keys):
            for k in keys:
                if r.get(k) not in (None, ""):
                    try:
                        return float(str(r[k]).replace(",", ""))
                    except ValueError:
                        return None
            return None
        short = num("shortInterest", "currentShortPositionQuantity", "Short Interest")
        avg_vol = num("averageDailyVolume", "averageDailyVolumeQuantity", "Avg Daily Volume")
        days = num("daysToCover", "daysToCoverQuantity", "Days to Cover")
        if days is None and short is not None and avg_vol:
            days = short / avg_vol
        shares_out = shares_out_by_symbol.get(symbol)
        out[symbol] = {
            "short_interest": short,
            "days_to_cover": days,
            "short_pct": (short / shares_out * 100.0) if (short is not None and shares_out) else None,
            "settlement_date": r.get("settlementDate") or r.get("Settlement Date"),
        }
    return out


def fetch_finra_short_interest(client: SecClient, shares_out_by_symbol=None) -> dict:
    """Skeleton fetch: FINRA_SHORT_INTEREST_URL must return JSON rows.

    FINRA's Query API needs registration/credentials; without a configured
    endpoint this returns {} and short fields remain None (documented limit).
    """
    url = os.environ.get("FINRA_SHORT_INTEREST_URL", "").strip()
    if not url:
        return {}
    try:
        payload = client.get_json(url)
        rows = payload if isinstance(payload, list) else payload.get("data") or payload.get("rows") or []
        return parse_finra_short_interest(rows, shares_out_by_symbol)
    except Exception:
        return {}
