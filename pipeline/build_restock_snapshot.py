#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把备货系统 dataset.json 转成 pangu-restock 交付截面（契约 docs/04 + schema）。

只读取本地私有数据并写出本地私有 JSON 文件；不调用网络、不写业务数据到仓库。
用法：python3 build_restock_snapshot.py [输出路径]
默认输出：../data/restock_snapshot_2026-12-11.json
"""
import argparse
import collections
import datetime
import json
import os
import re
from pathlib import Path
from zoneinfo import ZoneInfo


def load_config(path=None):
    env = os.environ.get("PANGU_PIPELINE_CONFIG")
    default = Path(__file__).resolve().parent.parent / "config" / "pipeline.json"
    p = Path(path or env or default).expanduser().resolve()
    if not p.exists():
        raise SystemExit(f"未找到配置文件: {p}（用 --config 或 PANGU_PIPELINE_CONFIG 指定）")
    cfg = json.loads(p.read_text(encoding="utf-8"))
    base = (p.parent / cfg.get("base_dir", ".")).resolve()
    return cfg, base


def resolve(base, value):
    p = Path(value).expanduser()
    return p if p.is_absolute() else (base / p)


def snap_date(d):
    """业务日期之前最近一个周六（早于 d）。"""
    return (d - datetime.timedelta(days=(d.weekday() - 5) % 7 or 7)).isoformat()


def iso_dt(s, tz="+08:00"):
    """'YYYY-MM-DD HH:MM:SS' / 'YYYY-MM-DD' -> 带时区的 ISO 8601。"""
    s = (s or "").strip()
    if len(s) == 10:
        return s + "T00:00:00" + tz
    return s.replace(" ", "T") + tz


def iso_date(s):
    s = (s or "").strip()
    return s if s else None


def int_or_none(v):
    if v is None or v == "":
        return None
    return int(v)


def load(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def build_box_specs(cfg, base):
    S = cfg.get("snapshot", {})
    src = resolve(base, S.get("boxspec") or cfg["inputs"]["boxspec_json"])
    rows = load(src)
    out, by_name = [], {}
    for r in rows:
        parts = [float(x) for x in str(r["innerCm"]).split("*")]
        while len(parts) < 3:
            parts.append(None)
        item = {
            "id": r["id"],
            "name": r["name"],
            "innerLengthCm": parts[0],
            "innerWidthCm": parts[1],
            "innerHeightCm": parts[2],
            "innerVolumeM3": float(r["innerVolumeM3"]),
            "perInnerBox": 1,
            "source": S.get("box_source", "采购规格表·内箱"),
            "container70M3InnerBoxes": r.get("container70M3InnerBoxes"),
        }
        out.append(item)
        by_name.setdefault(r["name"], item["id"])
    return out, by_name


def rebuild_platform_daily(dataset, cfg, base):
    """用与 build_dataset.py 相同的去重/归日规则重建 平台×仓组×日 出库，并与聚合值核对。"""
    sources = [resolve(base, x) for x in cfg["inputs"].get("outbound_details", [])]
    wh_group = {k: v["group"] for k, v in cfg["warehouses"].items()}
    cn = ZoneInfo(cfg.get("source_timezone", "Asia/Shanghai"))
    wh_tz = {k: ZoneInfo(v.get("timezone", "Asia/Shanghai")) for k, v in cfg["warehouses"].items()}
    daily = collections.Counter()
    seen = set()
    for f in sources:
        if not f.exists():
            raise SystemExit(f"缺少出库明细来源: {f}")
        with f.open(encoding="utf-8") as fh:
            for ln in fh:
                try:
                    o = json.loads(ln)
                except Exception:
                    continue
                no = o.get("outboundOrderNo")
                if not no or no in seen or str(o.get("status")) != "3":
                    continue
                wh = o.get("whCode")
                g = wh_group.get(wh)
                if not g:
                    continue
                t = o.get("outboundTime") or o.get("orderCreateTime") or ""
                if len(t) < 19:
                    continue
                dt = datetime.datetime.strptime(t, "%Y-%m-%d %H:%M:%S").replace(tzinfo=cn)
                d = dt.astimezone(wh_tz.get(wh, cn)).date().isoformat()
                pf = str(o.get("salesPlatform") or "未知")
                anyq = False
                for x in (o.get("products") or o.get("productList") or []):
                    q = x.get("qty", x.get("quantity"))
                    sku = x.get("sku")
                    if not sku or not q:
                        continue
                    daily[(d, g, pf)] += int(q)
                    anyq = True
                if anyq:
                    seen.add(no)
    # 与 dataset 聚合值核对（只核对，不改写）
    agg = collections.Counter()
    for p, g, q in dataset["outboundPlatform"]:
        agg[(p, g)] += int(q)
    got = collections.Counter()
    for (d, g, p), q in daily.items():
        got[(p, g)] += q
    if got != agg:
        raise SystemExit("平台日出库合计与 dataset.outboundPlatform 不一致，停止生成")
    return [{"date": d, "group": g, "platformCode": p, "qty": q}
            for (d, g, p), q in sorted(daily.items()) if q > 0]


def build_issues(dataset):
    issues = []
    # 1) 柜级 ETA 与入库单预计到仓冲突（与 engines.crossCheck 同口径）
    by_c = {}
    for o in dataset["inbound"]:
        c = o.get("container")
        if not c:
            continue
        x = by_c.setdefault(c, {
            "containerNo": c, "vesselEta": o.get("vesselEta") or "",
            "expected": o.get("expected") or "", "orders": [],
        })
        x["orders"].append(o["no"])
    for c, x in by_c.items():
        if x["vesselEta"] and x["expected"]:
            dd = (datetime.date.fromisoformat(x["expected"]) -
                  datetime.date.fromisoformat(x["vesselEta"])).days
            if abs(dd) >= 3:
                issues.append({
                    "code": "ETA_CONFLICT", "level": "warn", "scope": "container", "ref": c,
                    "message": f"海运预计到港 {x['vesselEta']} 与入库单预计到仓 {x['expected']} 相差 {dd} 天（{','.join(x['orders'])}）",
                })
    # 2) 采购有柜号但本期入库单无该柜号
    inb_containers = {o["container"] for o in dataset["inbound"] if o.get("container")}
    orphan = {}
    for p in dataset["purchases"]:
        c = p.get("container")
        if not c or c in inb_containers:
            continue
        orphan[c] = orphan.get(c, 0) + p["qty"]
    for c in sorted(orphan):
        issues.append({
            "code": "PURCHASE_WITHOUT_INBOUND", "level": "warn", "scope": "container", "ref": c,
            "message": f"采购发运证据 {int(orphan[c])} 套、本期入库单无该柜号；不计入在途，待人工确认",
        })
    return issues


def build(dataset, box_specs, box_by_name, platform_daily, issues, cfg, base):
    S = cfg.get("snapshot", {})
    DATE = S.get("date") or cfg["today"]
    CUTOFF = S.get("cutoff") or snap_date(datetime.date.fromisoformat(DATE))
    TZ = S.get("tz_offset", "+08:00")
    CAT_ORDER = S.get("category_order") or []
    CAT_ID = S.get("category_ids") or {}
    WH_NAME = S.get("warehouse_names") or {}
    WH_GROUP = {k: v["group"] for k, v in cfg["warehouses"].items()}
    COLOR_EN = S.get("color_en") or {}
    cats = set()
    sku_rows = []
    # 1) SKU 字典
    for s in dataset["skus"]:
        cat = s["cat"]
        if cat not in CAT_ID:
            raise SystemExit(f"未知类目: {cat}")
        cats.add(cat)
        hook = s.get("hook") or ""
        m = re.search(S.get("hook_count_pattern", r"带(\d+)个挂钩"), hook)
        box_name = (s.get("box") or {}).get("name") or ""
        box_id = box_by_name.get(box_name) if (s.get("box") or {}).get("innerVolumeM3") else None
        row = {
            "sku": s["sku"],
            "name": s.get("name", ""),
            "categoryId": CAT_ID[cat],
            "pack": int(s["pack"]),
            "color": s.get("color", ""),
            "hookText": hook if hook else "未注明",
            "size": s.get("size", ""),
            "lifecycle": "active",
            "boxSpecId": box_id,
            "substituteMain": None,
            "fam": s.get("fam"),
        }
        if m:
            row["hookCount"] = int(m.group(1))
        sku_rows.append(row)

    # 2) 主副 SKU（同 categoryId + pack + color，hookCount 最大为主品，较小者挂主品）
    groups = collections.defaultdict(list)
    for r in sku_rows:
        groups[(r["categoryId"], r["pack"], r["color"])].append(r)
    for key, members in groups.items():
        known = [m for m in members if "hookCount" in m]
        if len(known) < 2:
            continue
        top = max(m["hookCount"] for m in known)
        mains = [m["sku"] for m in known if m["hookCount"] == top]
        if len(mains) != 1:
            continue
        for m in known:
            if m["hookCount"] < top:
                m["substituteMain"] = mains[0]

    # 3) 配置
    groups_cfg = []
    lead = {x["group"]: x for x in dataset["leadTime"]}
    for i, g in enumerate(dataset["groups"], 1):
        l = lead.get(g["key"], {})
        ports = [p for p in re.split(r"[、,，]", g["ports"]) if p]
        groups_cfg.append({
            "key": g["key"],
            "order": i,
            "timezone": g["tz"],
            "leadTime": {"prep": l["prep"], "sea": l["sea"],
                         "port2pick": l["port2pick"], "pick2shelf": l["pick2shelf"]},
            "stopShip": g["key"] in S.get("stop_ship_groups", []),
            "ports": ports,
        })
    whs_cfg = []
    wh_codes = sorted({r["wh"] for r in dataset["inventory"]} |
                      {o["wh"] for o in dataset["inbound"]})
    for code in wh_codes:
        if code not in WH_GROUP:
            raise SystemExit(f"未知仓库代码: {code}")
        group = WH_GROUP[code]
        tz = next(g["timezone"] for g in groups_cfg if g["key"] == group)
        whs_cfg.append({"code": code, "name": WH_NAME.get(code, code), "group": group, "timezone": tz})
    defaults = dataset["defaults"]
    params = {k: defaults[k] for k in [
        "demandWindow", "trendWindow", "trendCapPct", "minDailyForTrend",
        "anchorWindow", "soldOutValidDays", "coverage", "pad", "shipBuffer",
        "containerVolume", "tolerancePct", "projectionDays", "freeRent", "newProductDays",
    ]}
    color_names = sorted({s["color"] for s in dataset["skus"] if s.get("color")})
    color_dict = [{"name": c, "patterns": [COLOR_EN[c], c]} for c in color_names if c in COLOR_EN]
    category_rules = S.get("category_rules") or []
    config = {
        "categories": [{"id": CAT_ID[c], "name": c, "order": i}
                       for i, c in enumerate([x for x in CAT_ORDER if x in cats], 1)],
        "warehouses": whs_cfg,
        "groups": groups_cfg,
        "transferPolicy": S.get("transfer_policy") or {
            "stoppedGroups": [],
            "targets": [{"group": g["key"], "ratio": defaults.get("splitEast" if i == 0 else "splitHouston", 0)}
                        for i, g in enumerate(groups_cfg) if i < 2],
        },
        "params": params,
        "seasonFactors": [],
        "attributes": {
            "packPattern": S.get("attributes", {}).get("packPattern", r"(\d+)(?:PCS|Pcs|pcs|PC|Pc)"),
            "hookPattern": S.get("attributes", {}).get("hookPattern", r"带(\d+)个挂钩|\+(\d+)H-"),
            "sizePattern": S.get("attributes", {}).get("sizePattern", r"(\d+cm)"),
            "colorDict": color_dict,
            "categoryRules": category_rules,
            "substituteRule": {"enabled": True,
                               "sameAttrs": ["categoryId", "pack", "color"],
                               "rankBy": "hookCountDesc"},
        },
        "platforms": [],
        "shopEnabled": False,
    }

    # 4) 库存
    stock = []
    for r in dataset["inventory"]:
        stock.append({
            "sku": r["sku"],
            "warehouseCode": r["wh"],
            "subject": r["subject"],
            "available": int(r["avail"]),
            "locked": int(r["lock"]),
            "transit": int(r["trans"]),
            "operateTime": (r["operateTime"] or "").replace(" ", "T") + "+08:00",
        })

    # 5) 入库单与五档
    def transit_state_and_conf(o):
        st = o.get("status")
        if st == 5:
            return "已取消", None
        if st == 4:
            return "已上架", "高"
        if st == 2:
            return "已到港未收货", "中"
        eta = o.get("portEta") or o.get("vesselEta") or ""
        etd = o.get("vesselEtd") or ""
        if eta and eta <= DATE:
            return "已到港未收货", "中"
        if etd and etd > DATE:
            return "已定船待装柜", "中"
        if etd and etd <= DATE:
            return "在途", "中"
        return "已定船待装柜", "低"

    inbound = []
    for o in dataset["inbound"]:
        ts, conf = transit_state_and_conf(o)
        eta_eff = o.get("portEta") or o.get("vesselEta") or None
        inbound.append({
            "inboundNo": o["no"],
            "warehouseCode": o["wh"],
            "group": o["group"],
            "status": int(o["status"]),
            "transitState": ts,
            "expectedDate": iso_date(o.get("expected")),
            "portEta": iso_date(eta_eff),
            "portEtaRaw": iso_date(o.get("portEta")),
            "etd": iso_date(o.get("vesselEtd")),
            "receivedAt": iso_date(o.get("received")),
            "shelvedAt": iso_date(o.get("shelf")),
            "containerNo": o.get("container") or None,
            "vessel": o.get("vessel") or None,
            "pod": o.get("pod") or None,
            "qty": int(o["qty"]),
            "purchaseQty": int_or_none(o.get("purchaseQty")),
            "confidence": conf,
            "lines": [{"sku": l["sku"], "qty": int(l["qty"]), "received": int(l.get("received") or 0)}
                      for l in o["lines"]],
            "remark": o.get("remark") or "",
            "etaSource": ("入库单" if o.get("portEta") else
                          ("海运DS" if o.get("vesselEta") else None)),
            "vesselEta": iso_date(o.get("vesselEta")),
            "vesselSrc": o.get("vesselSrc") or None,
            "statusName": o.get("statusName") or None,
            "created": iso_date(o.get("created")),
        })

    # 6) 出库日出库
    outbound = [{"date": d, "group": g, "sku": sku, "qty": int(q)}
                for d, g, sku, q in sorted(dataset["outbound"])]

    # 7) 海运柜、采购发运
    vessels = []
    for v in dataset["vessels"]:
        vessels.append({
            "containerNo": v["container"],
            "blNo": v.get("bl") or None,
            "pod": v.get("pod") or None,
            "etd": iso_date(v.get("etd")),
            "eta": iso_date(v.get("eta")),
            "vessel": v.get("vessel") or None,
            "voyage": v.get("voyage") or None,
            "source": v.get("src") or None,
            "status": v.get("status") or None,
            "carrier": v.get("carrier"),
        })
    purchases = []
    for p in dataset["purchases"]:
        purchases.append({
            "containerNo": p["container"],
            "contractNo": p.get("contract") or None,
            "category": p.get("category") or None,
            "pack": int_or_none(p.get("pack")),
            "qty": int(p["qty"]),
            "unit": "套",
            "supplier": p.get("supplier") or None,
            "status": p.get("status") or None,
        })

    # 8) 来源与质量
    meta_sources = dataset["meta"]["sources"]
    codes = S.get("source_codes") or [f"source.{i + 1}" for i in range(len(meta_sources))]
    if len(codes) != len(meta_sources):
        raise SystemExit("snapshot.source_codes 数量需与 dataset.meta.sources 一致")
    sources = []
    for code, s in zip(codes, meta_sources):
        at = s.get("at") or ""
        if code == "oms.outbound":
            at = (dataset["meta"]["builtAt"] or "")[:10]
        sources.append({
            "code": code,
            "name": s["name"],
            "api": s.get("api") or "",
            "scope": s.get("scope") or "",
            "status": "ok",
            "fetchedAt": iso_dt(at, TZ),
        })
    quality = []
    lvl = {"高": "high", "中": "medium", "低": "low"}
    for q in dataset["quality"]:
        quality.append({"item": q["item"], "level": lvl.get(q["level"], "medium"),
                        "detail": q["detail"], "handling": q.get("handling") or ""})

    meta = {
        "generatedAt": iso_dt(dataset["meta"]["builtAt"], TZ),
        "cutoffDate": CUTOFF,
        "generator": S.get("generator", "pangu-restock pipeline"),
        "ruleVersion": S.get("rule_version", "1.0"),
        "sources": sources,
    }
    return {
        "date": DATE,
        "meta": meta,
        "config": config,
        "skus": sku_rows,
        "stock": stock,
        "inboundOrders": inbound,
        "outboundDaily": outbound,
        "outboundPlatformDaily": platform_daily,
        "vessels": vessels,
        "purchases": purchases,
        "boxSpecs": box_specs,
        "issues": issues,
        "quality": quality,
        "summary": dataset.get("summary"),
        "leadTimeOrder": [x["group"] for x in dataset.get("leadTime", [])],
    }


def self_check(snap, cfg):
    S = cfg.get("snapshot", {})
    DATE = S.get("date") or cfg["today"]
    errs = []
    if snap["date"] != DATE:
        errs.append("date")
    cat_ids = {c["id"] for c in snap["config"]["categories"]}
    wh = {w["code"]: w for w in snap["config"]["warehouses"]}
    grp = {g["key"] for g in snap["config"]["groups"]}
    skus = {s["sku"]: s for s in snap["skus"]}
    boxes = {b["id"] for b in snap["boxSpecs"]}
    if len(skus) != len(snap["skus"]):
        errs.append("sku duplicate")
    for s in snap["skus"]:
        if s["categoryId"] not in cat_ids:
            errs.append(f"sku cat {s['sku']}")
        if s["boxSpecId"] is not None and s["boxSpecId"] not in boxes:
            errs.append(f"sku box {s['sku']}")
        if s.get("substituteMain") and s["substituteMain"] not in skus:
            errs.append(f"sub main {s['sku']}")
    for r in snap["stock"]:
        if r["sku"] not in skus or r["warehouseCode"] not in wh:
            errs.append(f"stock ref {r['sku']}/{r['warehouseCode']}")
        if r["available"] < 0 or r["locked"] < 0 or r["transit"] < 0:
            errs.append(f"stock neg {r['sku']}")
    for o in snap["inboundOrders"]:
        if o["warehouseCode"] not in wh or wh[o["warehouseCode"]]["group"] != o["group"]:
            errs.append(f"inbound wh {o['inboundNo']}")
        if o["group"] not in grp:
            errs.append(f"inbound grp {o['inboundNo']}")
        if sum(l["qty"] for l in o["lines"]) != o["qty"]:
            errs.append(f"inbound qty {o['inboundNo']}")
        for l in o["lines"]:
            if l["sku"] not in skus or l["qty"] < 1:
                errs.append(f"inbound line {o['inboundNo']}")
    seen = set()
    for r in snap["outboundDaily"]:
        k = (r["date"], r["group"], r["sku"])
        if k in seen or r["sku"] not in skus or r["group"] not in grp or r["date"] > snap["date"]:
            errs.append(f"outbound {k}")
        seen.add(k)
    seen = set()
    for r in snap["outboundPlatformDaily"]:
        k = (r["date"], r["group"], r["platformCode"])
        if k in seen or r["group"] not in grp or r["date"] > snap["date"]:
            errs.append(f"platform {k}")
        seen.add(k)
    if len({v["containerNo"] for v in snap["vessels"]}) != len(snap["vessels"]):
        errs.append("vessel dup")
    if len({b["id"] for b in snap["boxSpecs"]}) != len(snap["boxSpecs"]):
        errs.append("box dup")
    for c in snap["config"]["groups"]:
        for k in ("prep", "sea", "port2pick", "pick2shelf"):
            if not isinstance(c["leadTime"][k], int):
                errs.append(f"leadtime {c['key']} {k}")
    # 待收货合计可按配置期望值核对（可选）
    pend = sum(l["qty"] - (l["received"] if o["status"] == 2 else 0)
               for o in snap["inboundOrders"] if o["status"] in (1, 2) for l in o["lines"])
    expect = S.get("expect_pending_qty")
    if expect is not None and pend != expect:
        errs.append(f"pending qty {pend} != {expect}")
    if errs:
        raise SystemExit("自检失败: " + "; ".join(errs[:20]))
    return {
        "skus": len(snap["skus"]), "stock": len(snap["stock"]),
        "inbound": len(snap["inboundOrders"]), "inboundPending": sum(o["status"] in (1, 2) for o in snap["inboundOrders"]),
        "outboundDaily": len(snap["outboundDaily"]), "outboundPlatformDaily": len(snap["outboundPlatformDaily"]),
        "vessels": len(snap["vessels"]), "purchases": len(snap["purchases"]),
        "boxSpecs": len(snap["boxSpecs"]), "issues": len(snap["issues"]), "quality": len(snap["quality"]),
        "stockRows": len({(r["subject"], r["warehouseCode"], r["sku"]) for r in snap["stock"]}),
        "pendingQty": pend, "outboundQty": sum(r["qty"] for r in snap["outboundDaily"]),
    }


def main():
    ap = argparse.ArgumentParser(description="dataset.json -> pangu-restock API 截面 JSON")
    ap.add_argument("--config")
    ap.add_argument("--dataset", help="dataset.json 路径（默认 outputs.dataset）")
    ap.add_argument("--boxspec", help="采购箱规 JSON（默认 snapshot.boxspec）")
    ap.add_argument("--output", help="输出截面路径（默认 snapshot.output）")
    args = ap.parse_args()
    cfg, base = load_config(args.config)
    S = cfg.get("snapshot", {})
    dataset_path = resolve(base, args.dataset or cfg.get("outputs", {}).get("dataset", "data/dataset.json"))
    dataset = load(dataset_path)
    if args.boxspec:
        cfg.setdefault("snapshot", {})["boxspec"] = args.boxspec
    box_specs, box_by_name = build_box_specs(cfg, base)
    platform_daily = rebuild_platform_daily(dataset, cfg, base)
    issues = build_issues(dataset)
    snap = build(dataset, box_specs, box_by_name, platform_daily, issues, cfg, base)
    counts = self_check(snap, cfg)
    out = resolve(base, args.output or S.get("output", "data/restock_snapshot.json"))
    out.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(snap, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    out.write_bytes(raw)
    print(json.dumps({"output": str(out), "bytes": len(raw), "counts": counts}, ensure_ascii=False))


if __name__ == "__main__":
    main()
