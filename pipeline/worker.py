"""HK restock worker. All business data stays in memory and moves over HTTPS."""

import base64
import datetime
import json
import re
import secrets
import sys
import time
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path
from zoneinfo import ZoneInfo

from build_restock_snapshot import build_issues
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey


def key(name):
    return Ed25519PrivateKey.from_private_bytes(
        Path("/etc/pangu-pipeline/" + name).read_bytes()
    )


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


client = urllib.request.build_opener(NoRedirect)


def feed(day=None):
    b = json.dumps(
        dict(
            kind="outbound" if day else "stock",
            day=day or "",
            timestamp=int(time.time()),
            nonce=secrets.token_hex(12),
        )
    ).encode()
    s = base64.b64encode(key("feed").sign(b"restock-source-v1\n" + b)).decode()
    r = urllib.request.Request(
        "https://pangutech.online/restock-source/v1",
        data=b,
        headers={"X-Feed-Signature": s, "Content-Type": "application/json"},
    )
    with client.open(r, timeout=260) as res:
        return json.load(res)


CN = ZoneInfo("Asia/Shanghai")
DAY = datetime.timedelta(days=1)
URL = "https://198.84.104.201/restock/api/v1/"


def compact(v):
    return json.dumps(
        v, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    ).encode()


def encode(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def api(path, method="GET", body=None, headers=None):
    now = int(time.time())
    signed = (
        encode(compact({"alg": "EdDSA", "typ": "JWT"}))
        + "."
        + encode(
            compact(
                {
                    "iss": "hk-restock",
                    "aud": "pangu-restock:snapshots",
                    "iat": now,
                    "exp": now + 90,
                    "jti": secrets.token_hex(12),
                }
            )
        )
    )
    auth = "Bearer " + signed + "." + encode(key("publish").sign(signed.encode()))
    req = urllib.request.Request(
        URL + path,
        method=method,
        data=compact(body) if body is not None else None,
        headers={
            "Content-Type": "application/json",
            "Authorization": auth,
            **(headers or {}),
        },
    )
    with client.open(req, timeout=60) as res:
        return None if res.status == 204 else json.load(res)


class Rejected(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Rejected(code)


def quantity(value, code="stock"):
    require(type(value) is int and value >= 0, code)
    return value


def as_date(text):
    return datetime.date.fromisoformat(text[:10]).isoformat() if text else None


def source_time(text):
    ts = datetime.datetime.fromisoformat(text)
    return ts if ts.tzinfo else ts.replace(tzinfo=CN)


def update_outbound(snap, today, warehouses, known):
    # Refresh the previous local business day and everything after it.
    # Chinese calendar days start earlier than every configured US warehouse.
    start = datetime.date.fromisoformat(snap["date"]) - DAY
    require(0 <= (today - start).days <= 30, "outbound")
    sku_totals, platform_totals = Counter(), Counter()
    seen, counts = set(), Counter()
    scopes = None
    current = start
    while current <= today:
        groups = feed(current.isoformat())
        if scopes is None:
            scopes = {r["scope"] for r in groups}
        require(scopes and {r["scope"] for r in groups} == scopes, "source")
        for src in groups:
            for r in src["out"]:
                require(r["id"] not in seen, "outbound")
                seen.add(r["id"])
                warehouse = warehouses.get(r["whCode"])
                require(warehouse, "master")
                stamp = source_time(r["outboundTime"])
                date = stamp.astimezone(ZoneInfo(warehouse["timezone"])).date()
                if date < start:
                    continue
                require(date <= today, "outbound")
                k = date.isoformat(), warehouse["group"]
                q = 0
                for line in r["lines"]:
                    qty = quantity(line["qty"], "outbound")
                    if qty:
                        require(line["sku"] in known, "master")
                        sku_totals[k + (line["sku"],)] += qty
                        q += qty
                require(q, "outbound")
                platform_totals[k + (str(r["salesPlatform"] or "未知"),)] += q
                counts[k[0]] += 1
        current += DAY
    require(
        sku_totals and sum(sku_totals.values()) == sum(platform_totals.values()),
        "outbound",
    )
    for name, totals, field in [
        ("outboundDaily", sku_totals, "sku"),
        ("outboundPlatformDaily", platform_totals, "platformCode"),
    ]:
        rows = []
        for old in snap.get(name, []):
            if old["date"] < start.isoformat():
                rows.append(old)
            else:
                # Never silently erase a previously confirmed shipment.
                require(
                    totals[old["date"], old["group"], old[field]] >= old["qty"],
                    "outbound",
                )
        rows.extend(
            {"date": d, "group": g, field: item, "qty": q}
            for (d, g, item), q in sorted(totals.items())
        )
        snap[name] = rows
    daily = snap["outboundDaily"]
    dates = [r["date"] for r in daily]
    # The original snapshot has no order IDs or per-day order counts.
    # Do not add overlapping counts to a legacy cumulative total.
    snap["summary"].update(
        outboundRange=[min(dates), max(dates)],
        outboundRows=sum(r["qty"] for r in daily),
        outboundOrders=None,
    )
    snap["meta"]["outboundOrdersByDay"] = {
        **{
            d: n
            for d, n in snap["meta"].get("outboundOrdersByDay", {}).items()
            if d < start.isoformat()
        },
        **counts,
    }
    return scopes


def inventory(snap, groups, warehouses, known):
    previous = defaultdict(set)
    for row in snap["stock"]:
        previous[row["subject"]].add((row["warehouseCode"], row["sku"]))
    result = []
    # Match whole verified warehouse/SKU scopes, never labels or warehouse prefixes.
    for src in groups:
        latest = {}
        for row in src["stock"]:
            k = row["whCode"], row["sku"]
            require(k[0] in warehouses and k[1] in known, "master")
            stamp = source_time(row["operateTime"])
            if k in latest and stamp <= latest[k][0]:
                continue
            latest[k] = stamp, row["values"]
        match = [
            name for name, keys in previous.items() if keys and keys <= latest.keys()
        ]
        require(len(match) == 1, "master")
        subject = match[0]
        del previous[subject]
        for (wh, sku), (stamp, values) in sorted(latest.items()):
            result.append(
                dict(
                    warehouseCode=wh,
                    sku=sku,
                    subject=subject,
                    available=quantity(values["availableAmount"]),
                    locked=quantity(values["lockAmount"]),
                    transit=quantity(values["transportAmount"]),
                    operateTime=stamp.isoformat(),
                )
            )
    require(result and not previous, "master")
    snap["stock"] = result


def shipping(snap, rows, purchase_index):
    previous = {v["containerNo"]: v for v in snap["vessels"]}
    vessels = {}
    for r in rows:
        code = r["container"].strip()
        if not code or code in vessels:
            continue
        old = previous.get(code, {})
        vessels[code] = dict(
            containerNo=code,
            blNo=r.get("bl"),
            pod=r.get("podShort") or r.get("pod"),
            etd=as_date(r.get("etd")),
            eta=as_date(r.get("eta")),
            vessel=r.get("vessel"),
            voyage=r.get("voyage"),
            carrier=r.get("basis")
            if r["pending"]
            else r.get("carrier") or r.get("supp"),
            source=old.get("source")
            or ("DS·在途清单" if r["pending"] else "DS·已出账"),
            status="在途未出账"
            if r["pending"]
            else r.get("status") or r.get("dataNature") or "",
        )
    require(vessels and previous.keys() <= vessels.keys(), "source")
    snap["vessels"] = list(vessels.values())
    purchases = Counter()
    for p in snap["purchases"]:
        if p.get("containerNo"):
            require(p["containerNo"] in purchase_index, "source")
            purchases[p["containerNo"]] += p["qty"]
    return vessels, purchases


def inbound(snap, groups, warehouses, known, vessels, purchases, today):
    # Only the registered inbound account is allowed to supply these orders.
    sources = [g["inbound"] for g in groups if "inbound" in g]
    require(len(sources) == 1, "source")
    previous = {v["inboundNo"]: v for v in snap["inboundOrders"]}
    orders = {}
    pending, transport = Counter(), Counter()
    for row in snap["stock"]:
        transport[row["warehouseCode"], row["sku"]] += row["transit"]
    for r in sources[0]:
        no, wh, st = r["inboundOrderNo"], r["whCode"], r["status"]
        require(wh in warehouses and no not in orders and st in (1, 2, 4, 5), "stock")
        old = previous.get(no, {})
        lines = []
        for line in r["lines"]:
            sku = line["sku"]
            require(sku in known, "master")
            qty = quantity(line["quantity"])
            require(qty > 0, "stock")
            received = quantity(
                line.get("receivedQuantity")
                if st == 2
                else line.get("receivedQuantity") or 0
            )
            if st == 2:
                require(received <= qty, "stock")
            if st in (1, 2):
                pending[wh, sku] += qty - (received if st == 2 else 0)
            lines.append(dict(sku=sku, qty=qty, received=received))
        require(lines, "stock")
        remark = r.get("remark") or ""
        match = re.search(
            r"\b([A-Z]{4}\d{7})\b",
            " ".join([remark, r.get("referOrderNo") or "", r.get("trackingNo") or ""]),
        )
        container = match[1] if match else old.get("containerNo")
        v = vessels.get(container, {})
        eta = old.get("portEtaRaw")
        match = re.search(r"预计到港\s*(\d{1,2})[.\-月](\d{1,2})", remark)
        if match and (not eta or old.get("remark") != remark):
            year = datetime.date.fromisoformat(
                as_date(r.get("expectedDate")) or today.isoformat()
            ).year
            eta = datetime.date(year, int(match[1]), int(match[2])).isoformat()
        vessel = re.search(r"([A-Z][A-Z ]{3,}?)\s*[/ ]\s*(\d{2,4}[A-Z]?\d*E?)", remark)
        port = eta or v.get("eta")
        etd = v.get("etd")
        if st == 5:
            state, confidence = "已取消", None
        elif st == 4:
            state, confidence = "已上架", "高"
        elif st == 2 or (port and port <= today.isoformat()):
            state, confidence = "已到港未收货", "中"
        elif etd and etd <= today.isoformat():
            state, confidence = "在途", "中"
        else:
            state, confidence = "已定船待装柜", "中" if etd else "低"
        orders[no] = dict(
            old,
            inboundNo=no,
            warehouseCode=wh,
            group=warehouses[wh]["group"],
            status=st,
            transitState=state,
            confidence=confidence,
            statusName={1: "待到货", 2: "部分收货", 4: "已收货已上架", 5: "已取消"}[st],
            lines=lines,
            qty=sum(x["qty"] for x in lines),
            remark=remark,
            expectedDate=as_date(r.get("expectedDate")),
            receivedAt=as_date(r.get("receivedEndTime")),
            shelvedAt=as_date(r.get("shelfEndTime")),
            created=as_date(r.get("orderCreateTime")),
            containerNo=container,
            purchaseQty=purchases[container] if container else None,
            vessel=(vessel[1].strip() + " / " + vessel[2])
            if vessel
            else old.get("vessel") or v.get("vessel"),
            etd=etd,
            portEta=port,
            portEtaRaw=eta,
            vesselEta=v.get("eta"),
            vesselSrc=v.get("source"),
            etaSource="入库单" if eta else ("海运DS" if port else None),
            pod=v.get("pod") or old.get("pod"),
        )
    require(orders and previous.keys() <= orders.keys(), "stock")
    require(+pending == +transport, "stock")
    snap["inboundOrders"] = sorted(
        orders.values(), key=lambda r: r["expectedDate"] or "9999"
    )
    snap["summary"]["inboundQty"] = sum(pending.values())


def summarize(snap, today, stamp):
    orders, stock = snap["inboundOrders"], snap["stock"]
    summary = snap["summary"]
    summary.update(
        inventoryRows=len(stock),
        inboundOrders=len(orders),
        inboundPending=sum(x["status"] in (1, 2) for x in orders),
        inboundShelved=sum(x["status"] == 4 for x in orders),
        vessels=len(snap["vessels"]),
        stockAvail=sum(x["available"] for x in stock),
        stockLock=sum(x["locked"] for x in stock),
        stockTrans=sum(x["transit"] for x in stock),
    )
    snap["issues"] = build_issues(
        dict(
            inbound=[
                dict(
                    container=x["containerNo"],
                    vesselEta=x["vesselEta"],
                    expected=x["expectedDate"],
                    no=x["inboundNo"],
                )
                for x in orders
            ],
            purchases=[
                dict(container=x["containerNo"], qty=x["qty"])
                for x in snap["purchases"]
            ],
        )
    )
    snap["date"] = today.isoformat()
    snap["meta"].update(
        generatedAt=stamp,
        cutoffDate=(today - DAY * ((today.weekday() - 5) % 7 or 7)).isoformat(),
        generator="HK restock worker v1",
    )
    for src in snap["meta"]["sources"]:
        sizing = {
            "oms.inventory": str(len(stock)) + " 条库存",
            "oms.inbound": str(len(orders)) + " 张入库单",
            "oms.outbound": "至 " + summary["outboundRange"][1] + " 按仓库当地日期",
            "ds.vessels": str(summary["vessels"]) + " 柜",
        }
        if src["code"] in sizing:
            src.update(status="ok", fetchedAt=stamp, scope=sizing[src["code"]])
        if src["code"] == "ds.vessels":
            src["api"] = "航运 REST API"
    for q in snap.get("quality", []):
        if q["item"] == "入库单历史":
            q["detail"] = str(len(orders)) + " 张入库单"
        if q["item"] == "入库单缺柜号":
            q["detail"] = (
                str(sum(not o["containerNo"] and o["status"] in (1, 2) for o in orders))
                + " 张未收齐入库单缺柜号"
            )


def build(snap):
    now = datetime.datetime.now(CN)
    today = now.date()
    known = {x["sku"] for x in snap["skus"]}
    warehouses = {w["code"]: w for w in snap["config"]["warehouses"]}
    scopes = update_outbound(snap, today, warehouses, known)
    vessels, purchases = shipping(
        snap, api("pipeline/vessels"), set(api("pipeline/containers"))
    )
    groups = feed()
    require(scopes == {r["scope"] for r in groups}, "source")
    inventory(snap, groups, warehouses, known)
    inbound(snap, groups, warehouses, known, vessels, purchases, today)
    finished = datetime.datetime.now(CN)
    require(finished.date() == today, "source")
    summarize(snap, today, finished.isoformat(timespec="seconds"))
    return snap


def run(dry=False):
    job = None if dry else api("pipeline/claim", "POST")
    if not dry and not job:
        return
    headers = (
        {} if dry else {"X-Refresh-Id": str(job["id"]), "X-Base-Id": str(job["base"])}
    )
    stage = "source"
    try:
        current = api("snapshots/current")
        base = api("pipeline/base")
        require(
            current["id"] == base["id"] and (dry or job["base"] == base["id"]),
            "conflict",
        )
        snap = build(base["dataset"])
        stage = "validation"
        receipt = api("snapshots/validate", "POST", snap)
        require(
            receipt["currentId"] == base["id"] and receipt["date"] == snap["date"],
            "conflict",
        )
        for field, keyname in [
            ("skuCount", "skus"),
            ("outboundDailyRows", "outboundDaily"),
            ("stockRows", "stock"),
            ("inboundOrders", "inboundOrders"),
        ]:
            require(receipt[field] == len(snap[keyname]), "validation")
        print(
            "validated",
            receipt["date"],
            receipt["skuCount"],
            receipt["stockRows"],
            receipt["inboundOrders"],
            receipt["outboundDailyRows"],
            flush=True,
        )
        if dry:
            return
        stage = "publish"
        if snap["date"] == base["date"]:
            headers["If-Match"] = '"' + str(base["id"]) + '"'
        posted = api("snapshots/" + snap["date"], "PUT", snap, headers)
        confirm = api("snapshots/current")
        require(
            posted["id"] == confirm["id"] and confirm["sha256"] == receipt["sha256"],
            "conflict",
        )
        print("published", confirm["date"], confirm["version"], flush=True)
    except Exception as e:
        if isinstance(e, Rejected):
            stage = e.args[0]
        if isinstance(e, urllib.error.HTTPError):
            if e.code == 412:
                stage = "conflict"
            print("HTTP", e.code, flush=True)
        print("failed", stage, type(e).__name__, flush=True)
        if job:
            api("pipeline/fail?code=" + stage, "POST", headers=headers)
        raise SystemExit(1)


if __name__ == "__main__":
    try:
        if sys.argv[1:] not in (["--dry-run"], ["--poll"]):
            raise SystemExit(2)
        run(sys.argv[1] == "--dry-run")
    except Exception as error:
        print("service unavailable", type(error).__name__)
        raise SystemExit(1)
