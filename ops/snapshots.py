#!/usr/bin/env python3
"""HTTPS client for the restock snapshot API. The private key stays on this machine."""
import argparse
import base64
import datetime
import json
import hashlib
import urllib.parse
import os
import pathlib
import secrets
import sys
import time
import urllib.error
import urllib.request

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import load_ssh_private_key

BASE = "https://198.84.104.201/restock/api/v1"


def b64(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def token(key):
    now = int(time.time())
    header = {"alg": "EdDSA", "typ": "JWT"}
    payload = {"iss": "workbuddy", "aud": "pangu-restock:snapshots", "iat": now, "exp": now + 120}
    message = ".".join(b64(json.dumps(obj).encode()) for obj in (header, payload))
    return message + "." + b64(key.sign(message.encode("ascii")))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def call(key, method, path, body=None, version=None, content_type="application/json"):
    headers = {"Authorization": "Bearer " + token(key), "Content-Type": content_type}
    if version is not None:
        headers["If-Match"] = f'"{version}"'
    request = urllib.request.Request(BASE + "/" + path, data=body, headers=headers, method=method)
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=180) as response:
            result = json.load(response)
    except urllib.error.HTTPError as exc:
        error = exc.reason
        if exc.headers.get_content_type() == "application/json":
            info = json.load(exc)
            error = info["error"] + " " + " ".join(field["path"] for field in info.get("fields", []))
        raise SystemExit(f"HTTP {exc.code} {error}") from None
    return result


def read_data(path):
    limit = 50 * 1024 * 1024
    with path.open("rb") as source:
        body = source.read(limit + 1)
    if not body or len(body) > limit:
        raise SystemExit("文件为空或超过 50 MiB")
    return body


def invalid_constant(_):
    raise ValueError("JSON 不支持非有限数值")


def read_snapshot(path):
    if path.suffix.lower() != ".json":
        raise SystemExit("截面仅支持 .json 文件")
    body = read_data(path)
    doc = json.loads(body.decode("utf-8"), parse_constant=invalid_constant)
    if not isinstance(doc, dict):
        raise SystemExit("截面必须是 JSON 对象")
    date = doc["date"]
    if datetime.date.fromisoformat(date).isoformat() != date:
        raise SystemExit("date 格式应为 YYYY-MM-DD")
    return date, body, doc


def attachment(path, snapshot_id, ref_type, ref_id, label):
    if path.suffix.lower() not in (".pdf", ".jpg", ".jpeg", ".png", ".csv", ".xlsx", ".xls"):
        raise SystemExit("仅支持 PDF、JPG、PNG、CSV、XLSX、XLS 附件")
    if any(c in path.name for c in '"\\\r\n'):
        raise SystemExit("附件文件名含无效字符")
    data = read_data(path)
    boundary = secrets.token_hex(24)
    chunks = []
    fields = {"snapshotId": str(snapshot_id), "refType": ref_type, "refId": ref_id, "label": label}
    for name, value in fields.items():
        chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{path.name}"\r\n'
                  'Content-Type: application/octet-stream\r\n\r\n'.encode())
    chunks.extend((data, f"\r\n--{boundary}--\r\n".encode()))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}", data


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["status", "validate", "put", "upload", "file", "files", "history"])
    parser.add_argument("file", nargs="?", type=pathlib.Path)
    parser.add_argument("--date", default="current")
    parser.add_argument("--if-match", type=int, help="同日修订的当前截面 id")
    parser.add_argument("--snapshot-id", type=int, help="附件所属当前截面 id")
    parser.add_argument("--ref-type", choices=["snapshot","sku","container","inbound"])
    parser.add_argument("--ref-id")
    parser.add_argument("--limit", type=int, default=30)
    parser.add_argument("--label", default="", help="资料类型")
    parser.add_argument("--id", type=int, help="附件 id")
    parser.add_argument("--key", default=os.getenv("RESTOCK_KEY", "~/.ssh/pangu-purchase-deploy"))
    args = parser.parse_args()
    media = "application/json"
    if args.action in ("upload", "files") and not (args.ref_type and args.ref_id):
        parser.error("缺少 --ref-type 或 --ref-id")
    if args.action in ("status", "file", "files", "history"):
        if args.file:
            parser.error("查询操作不接受文件")
        method = "GET"
        body = None
        if args.action == "history":
            path = f"snapshots?limit={args.limit}"
        elif args.action == "files":
            path = "files?" + urllib.parse.urlencode({"refType": args.ref_type, "refId": args.ref_id})
        elif args.action == "file":
            if not args.id or args.id < 1:
                parser.error("缺少有效的 --id")
            path = f"files/{args.id}"
        else:
            date = args.date if args.date == "current" else datetime.date.fromisoformat(args.date).isoformat()
            path = f"snapshots/{date}"
    elif not args.file:
        parser.error("缺少文件路径")
    elif args.action == "upload":
        if not args.snapshot_id or args.snapshot_id < 1:
            parser.error("必须指定 --snapshot-id")
        body, media, data = attachment(args.file, args.snapshot_id, args.ref_type, args.ref_id, args.label)
        method, path = "POST", "files"
    else:
        date, body, doc = read_snapshot(args.file)
        if args.action == "validate":
            method, path = "POST", "snapshots/validate"
        else:
            method, path = "PUT", f"snapshots/{date}"
    if args.if_match is not None and (method != "PUT" or args.if_match < 1):
        parser.error("--if-match 仅适用于同日修订，必须为正整数")
    key = load_ssh_private_key(pathlib.Path(args.key).expanduser().read_bytes(), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        parser.error("需要已登记的 Ed25519 私钥")
    result = call(key, method, path, body, args.if_match, media)
    if args.action in ("validate","put"):
        counts = {"date": date, "skuCount": len(doc["skus"]),
                  "stockRows": len({(s["subject"], s["warehouseCode"], s["sku"]) for s in doc["stock"]}),
                  "inboundPending": sum(o["status"] == 1 for o in doc["inboundOrders"]),
                  "outboundDailyRows": len(doc["outboundDaily"])}
        counts.update({k:len(doc.get(k, [])) for k in ("inboundOrders","vessels","purchases","boxSpecs")})
        if any(result.get(k) != v for k,v in counts.items()):
            raise SystemExit("截面回执计数不一致，停止上传")
    if args.action == "upload":
        if result["size"] != len(data) or result["sha256"] != hashlib.sha256(data).hexdigest():
            raise SystemExit("附件回执校验失败")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as exc:
        sys.exit(str(exc))
