import unittest
from collections import Counter
from datetime import date, timedelta
from demand import estimate, posterior, progress


class TestModel(unittest.TestCase):
    def test_prior(self):
        self.assertEqual(posterior(.8, 0, 0, 100), .8)
        self.assertAlmostEqual(posterior(.8, 100, 100, 100), 1.22/1.5)
        self.assertAlmostEqual(posterior(.8, 1400, 1400, 100), .9)
        self.assertLess(posterior(.8, 40, 100, 100), .8)

    def test_pace(self):
        now = date(2026, 12, 10)
        days = [now - timedelta(days=n) for n in (7, 14, 21)]
        history = Counter({d:100 for d in days})
        self.assertEqual(progress({days[0]:40}, history, now), 0)
        self.assertEqual(progress(dict(zip(days, [50,48,65])), history, now), .5)

    def test_prophet(self):
        today = date(2026, 12, 10)
        start = today - timedelta(days=4)
        event = dict(categoryId="demo", start=start.isoformat(), end="2026-12-18", factor=.8, name="test")
        data = dict(date=today.isoformat(), at="2026-12-10T20:00:00+08:00",
                    config=dict(params=dict(demandWindow=30, trendCapPct=30,
                                            minDailyForTrend=1, trendWindow=7),
                                warehouses=[dict(timezone="America/New_York")]),
                    rules=dict(starts=[],periods=[event]),
                    skus=[dict(sku="a", categoryId="demo")],
                    stock=[dict(sku="a", available=1000, locked=0)],
                    outbound=[])
        for n in range(98, -1, -1):
            d = today - timedelta(days=n)
            qty = [140,110,110,110,110,60,60][d.weekday()]
            data["outbound"].append(dict(date=d.isoformat(),sku="a",qty=qty))
        first = estimate(data)["categories"][0]
        self.assertEqual(first["observed"],4)
        self.assertIsNotNone(first["backtest"])
        self.assertTrue(.8 < first["effective"] < .9)
        self.assertEqual(len(first["curve"]),731)
        self.assertGreater(first["curve"][4], first["curve"][2])
        data["outbound"][-1]["qty"]=55
        data["samples"]=[dict(at=str(today-timedelta(days=n))+"T20:00:00+08:00",
                              rows=[dict(date=str(today-timedelta(days=n)),sku="a",qty=55)])
                         for n in (7,14,21)]
        second=estimate(data)["categories"][0]
        self.assertTrue(second["partial"])
        self.assertEqual(second["observed"],5)
        self.assertGreater(second["effective"], first["effective"])
        self.assertEqual(first["curve"],second["curve"])
        data["rules"]["periods"]=[]
        neutral=estimate(data)["categories"][0]
        self.assertEqual(neutral["observed"],8)
        self.assertEqual(neutral["prior"],1)
        self.assertAlmostEqual(neutral["effective"],1,delta=.02)
        data["rules"]["periods"]=[event]
        data["stock"][0]["available"]=1
        protected=estimate(data)["categories"][0]
        self.assertEqual(protected["effective"], .8)
        self.assertEqual(protected["hold"], "stock")
        self.assertEqual(protected["trend"], 1)
        self.assertEqual(protected["expected"], 0)
        data["outbound"]=data["outbound"][-20:]
        self.assertEqual(estimate(data)["categories"],[])


if __name__ == "__main__":
    unittest.main()
