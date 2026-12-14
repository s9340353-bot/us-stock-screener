#!/usr/bin/env python3
"""Unit tests for indicators + parsers. Run: python3 -m unittest discover tests"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import fundamentals as fund
import indicators as ind
import massive
import universe


def bars_from_closes(closes, volumes=None, opens=None):
    bars = []
    for i, c in enumerate(closes):
        o = opens[i] if opens else (closes[i - 1] if i else c)
        bars.append({"date": f"2026-01-{i + 1:02d}", "o": o,
                     "h": max(o, c) * 1.01, "l": min(o, c) * 0.99,
                     "c": c, "v": (volumes[i] if volumes else 1000)})
    return bars


class TestIndicators(unittest.TestCase):
    def test_ma(self):
        self.assertEqual(ind.sma([1, 2, 3, 4, 5], 5), 3)
        self.assertIsNone(ind.sma([1, 2], 5))

    def test_ema_constant(self):
        self.assertAlmostEqual(ind.ema([10.0] * 30, 12), 10.0)

    def test_rsi_all_up_is_100(self):
        self.assertEqual(ind.rsi([float(i) for i in range(1, 40)], 14), 100.0)

    def test_rsi_all_down_is_0(self):
        self.assertEqual(ind.rsi([float(i) for i in range(40, 1, -1)], 14), 0.0)

    def test_macd_constant_is_zero(self):
        line, signal, hist = ind.macd([50.0] * 60)
        self.assertAlmostEqual(line, 0.0)
        self.assertAlmostEqual(signal, 0.0)
        self.assertAlmostEqual(hist, 0.0)

    def test_streak_down_five(self):
        closes = [20, 21, 22, 21, 20, 19, 18, 17]  # last 5 moves down
        out = ind.compute_all(bars_from_closes(closes))
        self.assertEqual(out["streak_down"], 5)
        self.assertEqual(out["streak_up"], 0)

    def test_ret_and_gap(self):
        closes = [100.0] * 25 + [110.0]
        bars = bars_from_closes(closes)
        bars[-1]["o"] = 105.0  # gap +5% vs prev close 100
        out = ind.compute_all(bars)
        self.assertAlmostEqual(out["ret5_pct"], 10.0)
        self.assertAlmostEqual(out["gap_pct"], 5.0)

    def test_vol_ratio_uses_prior_20(self):
        volumes = [1000] * 20 + [2500]
        out = ind.compute_all(bars_from_closes([10.0] * 21, volumes))
        self.assertAlmostEqual(out["vol_ratio20"], 2.5)

    def test_new_high_low_and_red_black(self):
        closes = [10.0] * 25
        bars = bars_from_closes(closes, opens=[11.0] * 25)  # all black candles
        bars[-1]["h"] = 99.0
        out = ind.compute_all(bars)
        self.assertTrue(out["new_high20"])
        self.assertEqual(out["black_streak"], 25)
        self.assertEqual(out["red_streak"], 0)

    def test_insufficient_history_none(self):
        out = ind.compute_all(bars_from_closes([10.0, 11.0]))
        self.assertIsNone(out["ma200"])
        self.assertIsNone(out["rsi14"])
        self.assertIsNone(out["macd"])

    def test_kd_bounds(self):
        bars = bars_from_closes([10 + (i % 5) for i in range(40)])
        k, d = ind.kd(bars)
        self.assertTrue(0 <= k <= 100 and 0 <= d <= 100)


class TestUniverseParse(unittest.TestCase):
    def test_nasdaq_listed(self):
        text = (
            "Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares\n"
            "AAPL|Apple Inc. Common Stock|Q|N|N|100|N|N\n"
            "QQQ|Invesco QQQ Trust|G|N|N|100|Y|N\n"
            "XYZW|XYZ Corp Warrant|S|N|N|100|N|N\n"
            "TEST|Test Issue Co|S|Y|N|100|N|N\n"
            "File Creation Time: 1215202600:00|||||||\n"
        )
        rows = universe.parse_nasdaq_listed(text)
        self.assertEqual([r["symbol"] for r in rows], ["AAPL", "QQQ"])
        self.assertEqual(rows[1]["type"], "etf")

    def test_other_listed_adr_and_preferred(self):
        text = (
            "ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol\n"
            "BABA|Alibaba Group Holding Ltd ADS|N|BABA|N|100|N|BABA\n"
            "BRK/B|Berkshire Hathaway Class B|N|BRK.B|N|100|N|BRK.B\n"
            "PFD|Some Preferred Shares|N|PFD|N|100|N|PFD\n"
        )
        rows = universe.parse_other_listed(text)
        self.assertEqual([r["symbol"] for r in rows], ["BABA", "BRK.B"])
        self.assertEqual(rows[0]["type"], "adr")
        self.assertEqual(rows[0]["exchange"], "NYSE")


class TestMassiveNoKey(unittest.TestCase):
    def test_missing_key_errors(self):
        old = os.environ.pop("MASSIVE_API_KEY", None)
        try:
            with self.assertRaises(massive.MassiveError):
                massive.require_api_key()
        finally:
            if old is not None:
                os.environ["MASSIVE_API_KEY"] = old


class TestFundamentalsParse(unittest.TestCase):
    def test_form4_parse(self):
        xml = """<ownershipDocument><nonDerivativeTable>
        <nonDerivativeTransaction>
          <transactionDate><value>2026-12-01</value></transactionDate>
          <transactionCoding><transactionCode>P</transactionCode></transactionCoding>
          <transactionAmounts>
            <transactionShares><value>1000</value></transactionShares>
            <transactionPricePerShare><value>10.5</value></transactionPricePerShare>
          </transactionAmounts>
        </nonDerivativeTransaction>
        <nonDerivativeTransaction>
          <transactionDate><value>2026-12-02</value></transactionDate>
          <transactionCoding><transactionCode>A</transactionCode></transactionCoding>
          <transactionAmounts>
            <transactionShares><value>500</value></transactionShares>
            <transactionPricePerShare><value>0</value></transactionPricePerShare>
          </transactionAmounts>
        </nonDerivativeTransaction>
        </nonDerivativeTable></ownershipDocument>"""
        txns = fund.parse_form4_xml(xml)
        self.assertEqual(len(txns), 1)
        self.assertEqual(txns[0]["value"], 10500.0)

    def test_13f_parse_skips_options(self):
        xml = """<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">
        <infoTable><nameOfIssuer>APPLE INC</nameOfIssuer><cusip>037833100</cusip>
        <value>1000</value><shrsOrPrnAmt><sshPrnamt>100</sshPrnamt>
        <sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt></infoTable>
        <infoTable><nameOfIssuer>APPLE INC</nameOfIssuer><cusip>037833100</cusip>
        <value>500</value><shrsOrPrnAmt><sshPrnamt>50</sshPrnamt>
        <sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt><putCall>Put</putCall></infoTable>
        </informationTable>"""
        rows = fund.parse_13f_information_table(xml)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["shares"], 100.0)

    def test_finra_parse(self):
        rows = [{"symbol": "REV1", "shortInterest": "1,000,000",
                 "averageDailyVolume": 250000, "settlementDate": "2026-11-28"}]
        out = fund.parse_finra_short_interest(rows, {"REV1": 10_000_000})
        self.assertEqual(out["REV1"]["days_to_cover"], 4.0)
        self.assertEqual(out["REV1"]["short_pct"], 10.0)

    def test_compute_fundamentals_ttm(self):
        def q(val, end):
            y, m, d = map(int, end.split("-"))
            start = f"{y}-{m - 2:02d}-01" if m > 2 else f"{y - 1}-{m + 10:02d}-01"
            return {"start": start, "end": end, "val": val, "filed": end}
        facts = {"facts": {"us-gaap": {
            "Revenues": {"units": {"USD": [
                q(100, "2025-03-31"), q(100, "2025-06-30"),
                q(100, "2025-09-30"), q(100, "2025-12-31")]}},
            "NetIncomeLoss": {"units": {"USD": [
                q(10, "2025-03-31"), q(10, "2025-06-30"),
                q(10, "2025-09-30"), q(10, "2025-12-31")]}},
            "StockholdersEquity": {"units": {"USD": [
                {"end": "2025-12-31", "val": 200, "filed": "2026-02-01"}]}},
        }}}
        out = fund.compute_fundamentals(facts)
        self.assertEqual(out["revenue_ttm"], 400)
        self.assertEqual(out["net_margin"], 10.0)
        self.assertEqual(out["roe"], 20.0)


if __name__ == "__main__":
    unittest.main()
