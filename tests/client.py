"""Run by TestHTTPSClient in a temporary directory with an ephemeral key."""
import contextlib
import hashlib
import io
import json
import pathlib
import sys

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import snapshots

assert sys.argv[1].startswith("https://127.0.0.1:")
snapshots.BASE = sys.argv[1] + "/api/v1"
key = Ed25519PrivateKey.from_private_bytes(sys.stdin.buffer.read(32))
pathlib.Path("test.key").write_bytes(key.private_bytes(
    serialization.Encoding.PEM, serialization.PrivateFormat.OpenSSH, serialization.NoEncryption()
))


def run(*args):
    sys.argv = ["snapshots.py", *args, "--key", "test.key"]
    with contextlib.redirect_stdout(io.StringIO()) as out:
        snapshots.main()
    return json.loads(out.getvalue())


body = pathlib.Path("fixture.json").read_bytes()
for name, data in [("data.js", body), ("invalid.json", b"window.DATA = " + body + b";"),
                   ("invalid.json", b'{"date":"2026-01-01","x":NaN}')]:
    pathlib.Path(name).write_bytes(data)
    try:
        snapshots.read_snapshot(pathlib.Path(name))
    except (SystemExit, ValueError):
        continue
    raise AssertionError("unexpected client input accepted")

import urllib.request
import urllib.error


def http(method, path, code, data=None, media="application/json", **headers):
    req = urllib.request.Request(snapshots.BASE + "/" + path, data=data, method=method, headers={
        "Content-Type":media, "Authorization":"Bearer " + snapshots.token(key), **headers})
    try:
        res = urllib.request.urlopen(req)
    except urllib.error.HTTPError as e:
        res = e
    value = json.load(res)
    assert res.status == code, (path, res.status, code, value.get("error"))
    if code == 422:
        assert value["fields"][0]["path"]
    if "ETag" in res.headers:
        assert res.headers["ETag"] == '"%d"' % value["id"]
    return value


def state():
    req = urllib.request.Request(snapshots.BASE[:-3] + "/state", headers={"X-Restock-User":"tester", "X-Pangu-Role":"admin"})
    return json.load(urllib.request.urlopen(req))


check = run("validate", "fixture.json")
assert check["status"] == "validated" and check["currentId"] == 0
assert run("status")["status"] == "empty" and state()["dataset"] is None
doc = json.loads(body)
path = "snapshots/" + doc["date"]
http("GET", path, 404)
http("PUT", path, 415, body, "application/javascript")
http("PUT", path, 400, b"window.DATA = " + body)
http("PUT", path, 400, b"\xef\xbb\xbf" + body)
http("PUT", path, 422, b"{}")
http("PUT", "snapshots/2026-01-02", 422, body)
receipt = http("PUT", path, 201, body)
assert receipt["sha256"] == check["sha256"] and receipt["version"] == 1
assert run("status", "--date", receipt["date"])["id"] == receipt["id"]
assert run("put", "fixture.json")["status"] == "unchanged"
assert state()["dataset"] == doc
doc["unknown"] = {"text":"保留", "amount":123.45678}
change = json.dumps(doc).encode()
http("PUT", path, 428, change)
http("PUT", path, 412, change, **{"If-Match":'"100"'})
pathlib.Path("change.json").write_bytes(change)
next_rev = run("put", "change.json", "--if-match", str(receipt["id"]))
assert next_rev["status"] == "imported" and next_rev["version"] == 2
http("PUT", path, 412, body, **{"If-Match":'"%d"' % receipt["id"]})
assert state()["dataset"] == doc
assert len(run("history")["items"]) == 2
http("GET","snapshots?limit=101",422)
ref = ("--ref-type","sku","--ref-id",doc["skus"][0]["sku"])
source = pathlib.Path(ref[-1] + "-库存.csv")
source.write_bytes("SKU,库存\n".encode())
args = ("upload",source.name,"--snapshot-id",str(next_rev["id"]),*ref,"--label","库存")
file = run(*args)
assert file["name"] == source.name and file["label"] == "库存"
assert file["sha256"] == hashlib.sha256(source.read_bytes()).hexdigest()
assert run(*args)["status"] == "unchanged"
assert run("file", "--id",str(file["id"])) == file
assert run("files", *ref)["items"] == [file]
source.write_bytes(b"changed")
http("POST","files",409,*snapshots.attachment(source,next_rev["id"],"sku",ref[-1],"库存")[:2])
http("POST","files",422,*snapshots.attachment(source,next_rev["id"],"sku","wrong","")[:2])
for kind, ident in [("snapshot",doc["date"]),("container",doc["vessels"][0]["containerNo"]),("inbound",doc["inboundOrders"][0]["inboundNo"]),("sku","missing")]:
    att = pathlib.Path(ident+".pdf")
    att.write_bytes(b"%PDF-1.4\n%%EOF")
    http("POST","files",404 if kind=="sku" else 201,*snapshots.attachment(att,next_rev["id"],kind,ident,"")[:2])
    http("POST","files",404,*snapshots.attachment(att,999,kind,ident,"")[:2])
doc["date"] = "2026-12-17"
assert http("PUT", "snapshots/"+doc["date"], 201, json.dumps(doc).encode())["version"] == 1
http("PUT", path, 409, body)
assert run("status","--date",receipt["date"])["id"] == next_rev["id"]
assert state()["id"] == run("status")["id"]
