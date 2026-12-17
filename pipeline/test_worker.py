import datetime
import unittest
from unittest.mock import patch

import worker
from build_restock_snapshot import snap_date
from lx_fetch import Client


class TestWorker(unittest.TestCase):
    def test_cutoff(self):
        self.assertEqual(snap_date(datetime.date(2026, 1, 4)), "2026-01-03")
        self.assertEqual(snap_date(datetime.date(2026, 1, 3)), "2025-12-27")

    def test_partial_list(self):
        client = Client.__new__(Client)
        client.page_size = 50
        client.max_pages = 1
        client.call = lambda *args: {
            "code": 200,
            "data": {"records": [{}], "total": 2, "pages": 2},
        }
        with self.assertRaises(RuntimeError):
            client.fetch_pages("list", "", "")

    def test_inbound(self):
        snap = {
            "stock": [dict(warehouseCode="A", sku="s", transit=3)],
            "inboundOrders": [],
            "summary": {},
        }
        data = [
            {
                "inbound": [
                    dict(
                        inboundOrderNo="1",
                        whCode="A",
                        status=2,
                        lines=[dict(sku="s", quantity=10, receivedQuantity=7)],
                    )
                ]
            }
        ]
        args = (
            snap,
            data,
            {"A": {"group": "G"}},
            {"s"},
            {},
            {},
            datetime.date(2026, 1, 4),
        )
        worker.inbound(*args)
        self.assertEqual(snap["inboundOrders"][0]["qty"], 10)
        self.assertEqual(snap["summary"]["inboundQty"], 3)
        snap["stock"][0]["transit"] = 10
        with self.assertRaises(worker.Rejected):
            worker.inbound(*args)

    def test_outbound(self):
        line = dict(
            id="1",
            whCode="A",
            outboundTime="2026-01-04 10:00:00",
            salesPlatform="web",
            lines=[dict(sku="s", qty=4)],
        )
        snap = {
            "date": "2026-01-04",
            "outboundDaily": [dict(date="2026-01-03", group="G", sku="s", qty=3)],
            "summary": {},
            "meta": {},
        }
        args = (
            snap,
            datetime.date(2026, 1, 4),
            {"A": {"group": "G", "timezone": "America/New_York"}},
            {"s"},
        )

        def feed(day):
            return [dict(scope="source", out=[line] if day == "2026-01-04" else [])]

        with patch.object(worker, "feed", feed):
            worker.update_outbound(*args)
            self.assertEqual(len(snap["outboundDaily"]), 1)
            self.assertEqual(snap["outboundDaily"][0]["qty"], 4)
            self.assertEqual(snap["outboundPlatformDaily"][0]["date"], "2026-01-03")
            line["lines"][0]["qty"] = 1
            with self.assertRaises(worker.Rejected):
                worker.update_outbound(*args)

    def test_unknown_warehouse(self):
        group = {"stock": [dict(sku="s", whCode="B")]}
        with self.assertRaises(worker.Rejected):
            worker.inventory({"stock": []}, [group], {"A": {}}, {"s"})
