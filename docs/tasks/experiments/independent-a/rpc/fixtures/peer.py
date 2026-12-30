import os, sys, json, time

mode = sys.argv[1]
if mode in ("pressure", "cancel"):
    time.sleep(0.20)
for line in sys.stdin.buffer:
    msg = json.loads(line)
    n = msg["id"]
    payload = "正常"
    if mode == "cancel" and n == 7:
        with open("marker", "a") as f:
            f.write("action\n")
    if mode == "delayed":
        if os.fork():
            os._exit(0)
        time.sleep(0.08)
    if mode == "stale" and n == 1:
        time.sleep(0.18)
    if mode == "disconnect":
        with open("marker", "a") as f:
            f.write("action\n")
        os._exit(1)
    if mode in ("ascii", "unterminated"):
        payload = "x" * 4194305
    if mode == "cjk":
        payload = "中" * 1500000
    data = json.dumps(
        {"id": n, "result": {"n": n, "payload": payload}}, ensure_ascii=False
    ).encode()
    if mode == "fragment":
        i = data.index(b"\xe6") + 1
        sys.stdout.buffer.write(data[:i])
        sys.stdout.buffer.flush()
        time.sleep(0.02)
        data = data[i:]
    sys.stdout.buffer.write(data + (b"" if mode in ("unterminated", "tail") else b"\n"))
    sys.stdout.buffer.flush()
    if mode == "unterminated":
        time.sleep(1.0)
    if mode not in ("pressure", "stale", "cancel"):
        break
