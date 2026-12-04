# Fake stream-json agent: per stdin line, one JSON line with its length, sha256
# and CR count; {"big": N} adds an N-byte field to test long output lines.
import sys, json, hashlib
sys.stdout.write(json.dumps({"type": "ready"}) + "\n"); sys.stdout.flush()
for line in sys.stdin.buffer:
    body = line.rstrip(b"\n")
    try:
        m = json.loads(body); ok = True
    except Exception:
        m = None; ok = False
    out = {"type": "got", "len": len(body), "sha": hashlib.sha256(body).hexdigest(), "ok": ok, "crs": body.count(b"\r")}
    if ok and m.get("big"):
        out["pad"] = "x" * int(m["big"])
    sys.stdout.write(json.dumps(out) + "\n"); sys.stdout.flush()
