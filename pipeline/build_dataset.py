#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Pangu 备货模块 · 数据集构建（配置驱动，无硬编码仓库/类目/SKU）

输入（路径均在私有配置文件 inputs 中指定，相对 base_dir）：
  OMS 库存 JSON、OMS 入库单 JSON、领星 OMS 出库明细 JSONL（可多段，按单号去重）
  海运 DS 柜期（HEADWAY 数据集，window.<global> = {...} 的 JS 文件）
  采购发运证据 JSON、采购箱规 JSON
输出：
  dataset.json   审计用完整数据集
  data.js        前端本地离线打开用（window.PANGU_DATA）；线上不使用该文件

用法：
  build_dataset.py [--config pipeline.json] [--dataset OUT.json] [--data-js OUT.js]
不传 --config 时读取 scripts/../config/pipeline.json（本地私有工作目录）或 PANGU_PIPELINE_CONFIG。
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


def load(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config")
    ap.add_argument("--dataset", help="覆盖配置 outputs.dataset")
    ap.add_argument("--data-js", help="覆盖配置 outputs.data_js")
    args = ap.parse_args()

    cfg, base = load_config(args.config)
    today = datetime.date.fromisoformat(cfg["today"])
    cn = ZoneInfo(cfg.get("source_timezone", "Asia/Shanghai"))
    wh_cfg = cfg["warehouses"]
    wh_group = {k: v["group"] for k, v in wh_cfg.items()}
    wh_tz = {k: ZoneInfo(v.get("timezone", "Asia/Shanghai")) for k, v in wh_cfg.items()}
    groups_cfg = cfg["groups"]
    group_keys = [g["key"] for g in groups_cfg]
    lead = cfg["lead_time"]
    defaults = cfg["defaults"]
    sku_rules = cfg["sku_rules"]
    inbound_rules = cfg["inbound_rules"]
    inputs = cfg["inputs"]
    vr = cfg.get("vessels_rules", {})

    def parse_sku(code):
        m = re.match(sku_rules["family_pattern"], code)
        if not m:
            return dict(sku_rules["unparsed"])
        fam, hookn, pack, rest = m.groups()
        fam_cfg = sku_rules["families"][fam]
        cat = fam_cfg["category"]
        color, size = rest, ""
        flags = re.I if "i" in str(sku_rules.get("size_flags", "i")) else 0
        ms = re.search(sku_rules["size_pattern"], rest or "", flags)
        if ms:
            size = ms.group(1).lower()
            color = rest[: ms.start()].strip("-")
        color = sku_rules.get("color_map", {}).get(color, color)
        if color in sku_rules.get("empty_colors", []):
            color = ""
        hook = (sku_rules["hook_text"].format(n=hookn) if hookn
                else sku_rules["hook_default"])
        return {"fam": fam_cfg.get("fam", fam), "cat": cat, "pack": int(pack),
                "color": color, "hook": hook, "size": size}

    box_map = sku_rules.get("box_map", {})

    def box_specs():
        rows = load(resolve(base, inputs["boxspec_json"]))
        out = {}
        for r in rows:
            out.setdefault(r["name"], r)
        return out

    inv = load(resolve(base, inputs["inventory"]))
    inb = load(resolve(base, inputs["inbound"]))
    boxes = box_specs()

    # ---------- 库存 ----------
    stock = collections.defaultdict(lambda: collections.defaultdict(lambda: {"avail": 0, "lock": 0, "trans": 0}))
    names = {}
    inv_rows = []
    latest = {}
    for r in inv["rows"]:
        g = wh_group.get(r["whCode"])
        if not g:
            continue
        k = (r["subject"], r["whCode"], r["sku"])
        cur = latest.get(k)
        if cur is None or (r.get("operateTime") or "") > (cur.get("operateTime") or ""):
            latest[k] = r
    for k, r in latest.items():
        g = wh_group[r["whCode"]]
        s = stock[r["sku"]][g]
        s["avail"] += r["available"] or 0
        s["lock"] += r["lock"] or 0
        s["trans"] += r["transport"] or 0
        names.setdefault(r["sku"], r["productName"])
        inv_rows.append({"sku": r["sku"], "subject": r["subject"], "wh": r["whCode"], "group": g,
                         "avail": r["available"], "lock": r["lock"], "trans": r["transport"],
                         "operateTime": r["operateTime"]})

    # ---------- 海运 DS ----------
    hv_path = resolve(base, inputs["vessels_js"])
    s = hv_path.read_text(encoding="utf-8")
    gj = inputs.get("vessels_global", "HEADWAY")
    j = s.index("{", s.index("window." + gj))
    k = s.rindex("};")
    hv = json.loads(s[j:k + 1])
    vessels = []
    seen = set()
    for x in hv.get("shipments", []):
        c = (x.get("container") or "").strip()
        if not c or c in seen:
            continue
        seen.add(c)
        vessels.append({"container": c, "bl": x.get("bl"), "pod": x.get("podShort") or x.get("pod"),
                        "etd": (x.get("etd") or "")[:10], "eta": (x.get("eta") or "")[:10],
                        "vessel": x.get("vessel"), "voyage": x.get("voyage"),
                        "carrier": x.get("carrier") or x.get("supp"),
                        "status": x.get("status") or x.get("dataNature") or "",
                        "src": vr.get("shipped_src", "DS·已出账")})
    for x in hv.get("pending", []):
        c = (x.get("container") or "").strip()
        if not c or c in seen:
            continue
        seen.add(c)
        vessels.append({"container": c, "bl": x.get("bl"), "pod": x.get("podShort") or x.get("pod"),
                        "etd": (x.get("etd") or "")[:10], "eta": (x.get("eta") or "")[:10],
                        "vessel": x.get("vessel"), "voyage": x.get("voyage"),
                        "carrier": x.get("basis"), "status": vr.get("pending_status", "在途未出账"),
                        "src": vr.get("pending_src", "DS·在途清单")})
    vessel_by_c = {v["container"]: v for v in vessels if v["container"]}

    # ---------- 采购发运 ----------
    ev = load(resolve(base, inputs["purchases_json"]))
    purchases = []
    for e in ev["entries"]:
        q = e.get("quantitySalesPacks")
        if not q:
            continue
        purchases.append({"container": e.get("containerId"), "contract": e.get("contractId"),
                          "category": e.get("category"), "pack": e.get("pack"),
                          "qty": q, "supplier": e.get("supplier"),
                          "status": e.get("shipmentQuantityStatus")})
    pur_by_c = collections.defaultdict(list)
    for x in purchases:
        pur_by_c[x["container"]].append(x)

    # ---------- 入库单 ----------
    pat_c = re.compile(inbound_rules["container_pattern"])
    inbound = []
    for o in inb["orders"]:
        lines = o.get("inboundSkuVOList") or []
        if not lines:
            continue
        remark = o.get("remark") or ""
        ref = o.get("referOrderNo") or ""
        cs = pat_c.findall(" ".join([remark, ref, o.get("trackingNo") or ""]))
        container = cs[0] if cs else ""
        vessel = ""
        mv = re.search(inbound_rules["vessel_pattern"], remark)
        if mv:
            vessel = mv.group(1).strip() + " / " + mv.group(2)
        port_eta = ""
        me = re.search(inbound_rules["port_eta_pattern"], remark)
        if me:
            mm, dd = int(me.group(1)), int(me.group(2))
            yr = today.year + (1 if mm < today.month - 6 else 0)
            try:
                port_eta = datetime.date(yr, mm, dd).isoformat()
            except ValueError:
                port_eta = ""
        v = vessel_by_c.get(container)
        inbound.append({
            "no": o["inboundOrderNo"], "wh": o["whCode"], "group": wh_group.get(o["whCode"], "待核"),
            "status": o["status"],
            "statusName": inbound_rules.get("status_names", {}).get(str(o["status"]), str(o["status"])),
            "expected": o.get("expectedDate") or "", "received": (o.get("receivedEndTime") or "")[:10],
            "shelf": (o.get("shelfEndTime") or "")[:10], "created": (o.get("orderCreateTime") or "")[:10],
            "remark": remark, "container": container, "vessel": vessel, "portEta": port_eta,
            "vesselEta": v["eta"] if v else "", "vesselEtd": v["etd"] if v else "",
            "pod": (v["pod"] if v and v.get("pod") else inbound_rules.get("pod_by_group", {}).get(
                wh_group.get(o["whCode"]), "")),
            "vesselSrc": v["src"] if v else "",
            "purchaseQty": sum(x["qty"] for x in pur_by_c.get(container, [])) if container else None,
            "lines": [{"sku": l["sku"], "qty": l.get("quantity") or 0, "received": l.get("receivedQuantity") or 0} for l in lines],
            "qty": sum((l.get("quantity") or 0) for l in lines),
        })

    inbound_orders = sorted(inbound, key=lambda x: x["expected"] or "9999")

    # ---------- 出库 ----------
    daily = collections.Counter()
    plat = collections.Counter()
    order_seen = set()
    dmin, dmax = None, None
    n_orders = 0

    def add_order(o):
        nonlocal dmin, dmax, n_orders
        no = o.get("outboundOrderNo")
        if not no or no in order_seen or str(o.get("status")) != "3":
            return
        wh = o.get("whCode")
        g = wh_group.get(wh)
        if not g:
            return
        t = o.get("outboundTime") or o.get("orderCreateTime") or ""
        if len(t) < 19:
            return
        dt = datetime.datetime.strptime(t, "%Y-%m-%d %H:%M:%S").replace(tzinfo=cn)
        d = dt.astimezone(wh_tz.get(wh, cn)).date().isoformat()
        prods = o.get("products") or o.get("productList") or []
        qty_any = False
        pf = str(o.get("salesPlatform") or "未知")
        for x in prods:
            q = x.get("qty", x.get("quantity"))
            sku = x.get("sku")
            if not sku or not q:
                continue
            daily[(d, g, sku)] += int(q)
            plat[(pf, g)] += int(q)
            qty_any = True
        if qty_any:
            order_seen.add(no)
            n_orders += 1
            dmin = d if not dmin or d < dmin else dmin
            dmax = d if not dmax or d > dmax else dmax

    for rel in inputs.get("outbound_details", []):
        f = resolve(base, rel)
        if not f.exists():
            print("缺失来源", f.name)
            continue
        n0 = n_orders
        for ln in f.open(encoding="utf-8"):
            try:
                add_order(json.loads(ln))
            except Exception:
                pass
        print("  ", f.name, "新增订单", n_orders - n0)

    # ---------- SKU 目录 ----------
    all_sku = set(stock.keys()) | {x["sku"] for o in inbound for x in o["lines"]} | {k[2] for k in daily}
    skus = []
    name_hook_re = re.compile(sku_rules["name_hook_pattern"], re.I)
    clasp_word = sku_rules.get("name_hook_clasp_word", "Clasp")
    for code in sorted(all_sku):
        meta = parse_sku(code)
        nm = names.get(code, "")
        mh = name_hook_re.search(nm)
        if mh:
            meta["hook"] = sku_rules["hook_text"].format(n=mh.group(1))
        elif clasp_word not in nm and meta.get("hook") == sku_rules["hook_default"]:
            meta["hook"] = sku_rules["hook_default"]
        box_name = box_map.get(f"{meta['fam']}|{meta['pack']}")
        box = boxes.get(box_name) if box_name else None
        st = {}
        for g in group_keys:
            v = stock.get(code, {}).get(g)
            st[g] = {"avail": v["avail"], "lock": v["lock"], "trans": v["trans"]} if v else None
        skus.append({
            "sku": code, "name": nm,
            **{k: meta[k] for k in ("cat", "pack", "color", "hook", "size")},
            "fam": meta["fam"], "stock": st,
            "box": ({"name": box_name, "innerCm": box["innerCm"], "innerVolumeM3": box["innerVolumeM3"],
                     "innerBoxesPer70Cbm": box["container70M3InnerBoxes"],
                     "basis": sku_rules.get("box_found_basis", "箱规表·内箱")} if box
                    else {"name": box_name or "", "innerCm": None, "innerVolumeM3": None,
                          "innerBoxesPer70Cbm": None,
                          "basis": sku_rules.get("box_missing_basis", "无匹配箱规")}),
        })

    # ---------- 数据质量 ----------
    quality = []
    qrules = cfg.get("quality_rules", {})
    no_box = [x["sku"] for x in skus if not x["box"]["innerVolumeM3"]]
    no_c = [x for x in inbound if not x["container"] and x["status"] in (1, 2)]
    qfields = {"no_box": len(no_box), "evidence": len(ev["entries"]), "purchases": len(purchases),
               "inbound": len(inbound), "count": len(no_c), "skus": len(skus), "rows": len(inv_rows)}

    def add_q(key):
        r = qrules.get(key)
        if not r:
            return
        quality.append({"level": r["level"], "item": r["item"],
                        "detail": r["detail"].format(**qfields), "handling": r["handling"]})

    if no_box:
        add_q("no_box")
    add_q("timezone")
    add_q("warehouse_merge")
    add_q("purchase_coverage")
    add_q("inbound_history")
    if no_c:
        add_q("missing_container")

    # ---------- 汇总 ----------
    summary = {
        "skuCount": len(skus), "inventoryRows": len(inv_rows),
        "inboundOrders": len(inbound), "inboundPending": sum(1 for x in inbound if x["status"] in (1, 2)),
        "inboundShelved": sum(1 for x in inbound if x["status"] == 4),
        "vessels": len(vessels), "purchaseEntries": len(purchases),
        "outboundOrders": n_orders, "outboundRows": sum(daily.values()),
        "outboundRange": [dmin, dmax],
        "stockAvail": sum((v or {}).get("avail", 0) for x in skus for v in x["stock"].values()),
        "stockLock": sum((v or {}).get("lock", 0) for x in skus for v in x["stock"].values()),
        "stockTrans": sum((v or {}).get("trans", 0) for x in skus for v in x["stock"].values()),
        "inboundQty": sum(l["qty"] - (l["received"] if x["status"] == 2 else 0)
                          for x in inbound if x["status"] in (1, 2) for l in x["lines"]),
    }

    src_fields = {
        "inbound_count": len(inbound), "outbound_orders": n_orders,
        "outbound_from": dmin, "outbound_to": dmax, "vessel_count": len(vessels),
        "purchase_count": len(purchases), "evidence": len(ev["entries"]),
        "now_date": datetime.datetime.now().strftime("%Y-%m-%d"),
    }
    at_values = {
        "inventory.fetchedAt": inv.get("fetchedAt", ""),
        "inbound.fetchedAt": inb.get("fetchedAt", ""),
        "today": src_fields["now_date"],
        "vessels.built": (hv.get("meta") or {}).get("built", ""),
        "purchases.asOf": ev.get("asOf", ""),
    }
    sources = []
    for item in cfg.get("sources", []):
        at_spec = str(item.get("at", ""))
        sources.append({
            "name": item["name"],
            "api": item.get("api", ""),
            "scope": str(item.get("scope", "")).format(**src_fields),
            "at": at_values.get(at_spec, at_spec),
        })

    ds = {
        "meta": {"module": cfg.get("module_name", "Pangu 备货系统"),
                 "version": cfg.get("dataset_version", "v1.0"),
                 "builtAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                 "today": today.isoformat(),
                 "sources": sources},
        "groups": groups_cfg, "leadTime": lead, "defaults": defaults,
        "skus": skus, "inventory": inv_rows, "inbound": inbound_orders, "vessels": vessels,
        "purchases": purchases, "quality": quality, "summary": summary,
        "outbound": [[k[0], k[1], k[2], v] for k, v in sorted(daily.items())],
        "outboundPlatform": [[k[0], k[1], v] for k, v in sorted(plat.items())],
    }
    outputs = cfg.get("outputs", {})
    dataset_path = resolve(base, args.dataset or outputs.get("dataset", "data/dataset.json"))
    dataset_path.parent.mkdir(parents=True, exist_ok=True)
    dataset_path.write_text(json.dumps(ds, ensure_ascii=False, indent=1), encoding="utf-8")

    js_path = resolve(base, args.data_js or outputs.get("data_js", "assets/data.js"))
    if args.data_js != "-":
        js_path.parent.mkdir(parents=True, exist_ok=True)
        js = ("/* 由 pipeline/build_dataset.py 生成，勿手改。来源与口径见 dataset.json */\n"
              "window.PANGU_DATA = " + json.dumps(ds, ensure_ascii=False, separators=(",", ":")) + ";\n")
        js_path.write_text(js, encoding="utf-8")

    print(json.dumps(summary, ensure_ascii=False, indent=1))
    print("dataset", dataset_path.stat().st_size // 1024, "KB",
          "| data.js", js_path.stat().st_size // 1024 if js_path.exists() else 0, "KB")


if __name__ == "__main__":
    main()
