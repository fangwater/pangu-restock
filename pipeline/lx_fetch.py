#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Pangu 备货模块 · 领星 OMS 取数（只读，配置驱动）

鉴权：authcode = HmacSHA256(appSecret, appKey + sorted_compact_json(data) + reqTime) -> hex 小写
      authcode 放 query，其余放 body：{appKey, reqTime, data}。
凭证：只从环境变量读取（变量名由配置文件 accounts[].key_env / secret_env 指定），
      不写入任何文件、不打印、不进入仓库。
用法：
  lx_fetch.py inventory [--config pipeline.json] [--data-dir DATA]
  lx_fetch.py inbound  [--config ...] [--account 名称]
  lx_fetch.py outbound --account 名称 --start "YYYY-MM-DD HH:MM:SS" [--end ...] [--suffix _标记] [--config ...]
"""
import argparse
import hashlib
import hmac
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
import threading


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


def compact(o):
    return json.dumps(o, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


class Client:
    def __init__(self, cfg, base):
        self.f = cfg.get("fetch", {})
        self.base_url = self.f.get("base_url", "https://api.xlwms.com").rstrip("/")
        self.page_size = int(self.f.get("page_size", 50))
        self.max_pages = int(self.f.get("max_pages", 400))
        self.data_dir = resolve(base, self.f.get("data_dir", "data"))
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.accounts = {a["name"]: a for a in self.f.get("accounts", [])}
        self.default_account = self.f.get("inbound_account") or (
            next(iter(self.accounts), None) if self.accounts else None
        )

    def account(self, name=None):
        name = name or self.default_account
        if not name or name not in self.accounts:
            raise SystemExit(f"未知账号: {name}（可选: {', '.join(self.accounts) or '无'}）")
        return self.accounts[name]

    def creds(self, acc):
        key = os.environ.get(acc.get("key_env", ""), "")
        secret = os.environ.get(acc.get("secret_env", ""), "")
        if not key or not secret:
            raise SystemExit(f"缺少账号 {acc['name']} 的凭证环境变量 {acc.get('key_env')}/{acc.get('secret_env')}")
        return key, secret

    def call(self, path, data, key, secret, timeout=90, retries=4):
        last = None
        for _ in range(retries):
            rt = str(int(time.time()))
            ac = hmac.new(secret.encode(), (key + compact(data) + rt).encode(), hashlib.sha256).hexdigest()
            body = {"appKey": key, "reqTime": rt, "data": data}
            p = subprocess.run(
                ["curl", "-sS", "-m", str(timeout), "-X", "POST", f"{self.base_url}{path}?authcode={ac}",
                 "-H", "Content-Type: application/json", "-H", "accept: application/json",
                 "--data-binary", json.dumps(body, ensure_ascii=False)],
                capture_output=True, text=True)
            if p.returncode != 0:
                last = {"code": -1, "msg": (p.stderr or "")[:300]}
                time.sleep(3)
                continue
            try:
                r = json.loads(p.stdout)
            except Exception:
                last = {"code": -2, "msg": p.stdout[:300]}
                time.sleep(2)
                continue
            if str(r.get("code")) == "200":
                return r
            last = r
            if str(r.get("code")) in ("500", "502", "503"):
                time.sleep(3)
                continue
            return r
        return last

    def fetch_pages(self, path, key, secret, extra=None):
        rows, page, total = [], 1, None
        while page <= self.max_pages:
            data = {"page": page, "pageSize": self.page_size}
            if extra:
                data.update(extra)
            r = self.call(path, data, key, secret)
            if str(r.get("code")) != "200":
                raise RuntimeError(f"{path} 失败 code={r.get('code')} msg={r.get('msg')}")
            d = r.get("data") or {}
            recs = d.get("records") or []
            total = d.get("total")
            rows.extend(recs)
            pages = d.get("pages") or 1
            if page >= pages or not recs:
                break
            page += 1
        return rows, total

    # ---------- 库存 ----------
    def do_inventory(self):
        out = {"fetchedAt": time.strftime("%Y-%m-%d %H:%M:%S"), "accounts": {}, "rows": []}
        for name, acc in self.accounts.items():
            k, s = self.creds(acc)
            rows, total = self.fetch_pages("/openapi/v1/integratedInventory/pageOpen", k, s)
            out["accounts"][name] = {"total": total, "rows": len(rows)}
            for r in rows:
                ps = r.get("productStockDtl") or {}
                bs = r.get("boxStockDtl") or {}
                out["rows"].append({
                    "subject": name, "whCode": r.get("whCode"), "whName": r.get("whName"),
                    "sku": r.get("sku"), "skuId": r.get("skuId"), "productName": r.get("productName"),
                    "available": ps.get("availableAmount", 0), "lock": ps.get("lockAmount", 0),
                    "transport": ps.get("transportAmount", 0),
                    "boxAvailable": bs.get("availableAmount", 0), "boxTransport": bs.get("transportAmount", 0),
                    "totalAmount": r.get("totalAmount"), "operateTime": r.get("operateTime"),
                })
        path = self.data_dir / "inventory.json"
        path.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
        print("inventory rows", len(out["rows"]), out["accounts"])

    # ---------- 入库单 ----------
    def do_inbound(self, account=None):
        acc = self.account(account)
        k, s = self.creds(acc)
        rows, total = self.fetch_pages("/openapi/v1/inboundOrder/pageList", k, s)
        details = []
        for i in range(0, len(rows), 50):
            nos = [x["inboundOrderNo"] for x in rows[i:i + 50]]
            r = self.call("/openapi/v1/inboundOrder/detail", {"inboundOrderNoList": nos}, k, s)
            if str(r.get("code")) != "200":
                print("detail fail", r.get("code"), r.get("msg"))
                continue
            details.extend(r.get("data") or [])
        path = self.data_dir / "inbound.json"
        path.write_text(json.dumps(
            {"fetchedAt": time.strftime("%Y-%m-%d %H:%M:%S"), "total": total, "orders": details},
            ensure_ascii=False, indent=1), encoding="utf-8")
        print("inbound orders", total, "details", len(details))

    # ---------- 出库单 ----------
    def do_outbound(self, account, start, end=None, suffix=""):
        acc = self.account(account)
        k, s = self.creds(acc)
        end = end or time.strftime("%Y-%m-%d %H:%M:%S")
        extra = {"timeType": "orderCreateTime", "startTime": start, "endTime": end}
        rows, total = self.fetch_pages("/openapi/v1/outboundOrder/pageList", k, s, extra=extra)
        print("outbound orders", total, "list", len(rows))
        list_name = acc.get("outbound_list_file") or f"outbound_list_{acc['name']}.json"
        (self.data_dir / list_name).write_text(json.dumps(
            {"fetchedAt": time.strftime("%Y-%m-%d %H:%M:%S"), "start": start, "end": end,
             "total": total, "rows": rows}, ensure_ascii=False), encoding="utf-8")

        todo = [r["outboundOrderNo"] for r in rows if str(r.get("status")) == "3"]
        print("已出库单", len(todo))
        prefix = acc.get("outbound_detail_prefix") or f"outbound_detail_{acc['name']}"
        detail_path = self.data_dir / (prefix + suffix + ".jsonl")
        batches = [todo[i:i + 50] for i in range(0, len(todo), 50)]
        lock, done = threading.Lock(), [0]

        def work(nos):
            r = self.call("/openapi/v1/outboundOrder/detail", {"outboundOrderNoList": nos}, k, s)
            if str(r.get("code")) != "200":
                time.sleep(2)
                r = self.call("/openapi/v1/outboundOrder/detail", {"outboundOrderNoList": nos}, k, s)
            if str(r.get("code")) != "200":
                return nos, None
            return nos, r.get("data") or []

        with detail_path.open("w", encoding="utf-8") as f, ThreadPoolExecutor(max_workers=6) as ex:
            futs = [ex.submit(work, b) for b in batches]
            for fu in as_completed(futs):
                nos, data = fu.result()
                if data is None:
                    print("detail fail batch", nos[:1])
                    continue
                with lock:
                    for d in data:
                        f.write(json.dumps(d, ensure_ascii=False) + "\n")
                    done[0] += len(nos)
                    if done[0] % 1000 < 50:
                        print("  detail", done[0])
        print("outbound detail orders", done[0])


def main():
    ap = argparse.ArgumentParser(description="Pangu 备货模块 · 领星 OMS 取数（只读）")
    ap.add_argument("action", choices=["inventory", "inbound", "outbound"])
    ap.add_argument("--config", help="流水线配置文件（默认 config/pipeline.json 或 PANGU_PIPELINE_CONFIG）")
    ap.add_argument("--data-dir", help="覆盖配置中的取数输出目录")
    ap.add_argument("--account", help="账号名称（inbound/outbound；默认配置 inbound_account 或首个账号）")
    ap.add_argument("--start", help="出库起止时间（YYYY-MM-DD HH:MM:SS），默认配置 outbound_default_start")
    ap.add_argument("--end", help="出库结束时间（YYYY-MM-DD HH:MM:SS），默认当前时间")
    ap.add_argument("--suffix", default="", help="出库明细文件名后缀（重抓标记）")
    args = ap.parse_args()

    cfg, base = load_config(args.config)
    client = Client(cfg, base)
    if args.data_dir:
        client.data_dir = resolve(base, args.data_dir)
        client.data_dir.mkdir(parents=True, exist_ok=True)
    if args.action == "inventory":
        client.do_inventory()
    elif args.action == "inbound":
        client.do_inbound(args.account)
    else:
        start = args.start or client.f.get("outbound_default_start")
        if not start:
            ap.error("outbound 需要 --start 或在配置 fetch.outbound_default_start 指定起始时间")
        client.do_outbound(args.account, start, args.end, args.suffix)


if __name__ == "__main__":
    main()
