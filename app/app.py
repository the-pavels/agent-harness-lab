"""The demo shop: one small HTTP service that can play any of six roles.

The role comes from the SERVICE environment variable, so one image backs every
workload. Standard library only.

Each role reads its dependencies from required environment variables and exits
with a clear message if one is missing. It never exits because a dependency is
down: that request fails with a 502 and a log line, and the next one retries.
"""
import json
import os
import random
import signal
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

SERVICE = os.environ.get("SERVICE", "")
PORT = int(os.environ.get("PORT", "8080"))

REQUIRED = {
    "frontend": ["CATALOG_URL", "CART_URL", "CHECKOUT_URL"],
    "catalog": [],
    "cart": ["REDIS_URL"],
    "checkout": ["DATABASE_URL", "PAYMENTS_URL"],
    "payments": [],
    "loadgen": ["FRONTEND_URL"],
}

PRODUCTS = [
    {"id": "mug", "name": "Coffee mug", "price": 12.0},
    {"id": "tee", "name": "T-shirt", "price": 25.0},
    {"id": "cap", "name": "Cap", "price": 18.0},
    {"id": "sticker", "name": "Sticker pack", "price": 4.0},
]

# Probe endpoints are not logged, so logs show only real traffic.
QUIET_PATHS = {"/healthz", "/readyz"}


def log(level, message):
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    print(f"{stamp} {level:<5} {SERVICE}: {message}", flush=True)


class UpstreamError(Exception):
    pass


def call(method, url, body=None, timeout=2.0):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        url, data=data, method=method, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.load(response)
    except urllib.error.HTTPError as e:
        raise UpstreamError(f"{method} {url} returned {e.code}") from None
    except (urllib.error.URLError, OSError) as e:
        raise UpstreamError(f"{method} {url} failed: {getattr(e, 'reason', e)}") from None


def redis(url, *args):
    """Send one command to Redis and return its reply. Enough RESP for GET and INCR."""
    target = urlparse(url)
    host, port = target.hostname, target.port or 6379
    parts = [str(a).encode() for a in args]
    payload = b"*%d\r\n" % len(parts) + b"".join(b"$%d\r\n%s\r\n" % (len(p), p) for p in parts)
    try:
        with socket.create_connection((host, port), timeout=2) as conn:
            conn.sendall(payload)
            reply = conn.makefile("rb")
            line = reply.readline().rstrip(b"\r\n")
            if line[:1] == b"$":
                size = int(line[1:])
                return None if size < 0 else reply.read(size + 2)[:-2].decode()
    except OSError as e:
        raise UpstreamError(f"redis {host}:{port} failed: {e}") from None
    if not line:
        raise UpstreamError(f"redis {host}:{port} closed the connection")
    if line[:1] == b"-":
        raise UpstreamError(f"redis {host}:{port} error: {line[1:].decode()}")
    return line[1:].decode()


def handle(method, path):
    """Return (status, payload) for one request to this role."""
    env = os.environ
    if SERVICE == "catalog" and (method, path) == ("GET", "/products"):
        return 200, {"products": PRODUCTS}

    if SERVICE == "payments" and (method, path) == ("POST", "/charge"):
        time.sleep(random.uniform(0.01, 0.05))
        return 200, {"status": "approved", "payment_id": f"pay_{random.randrange(16**8):08x}"}

    if SERVICE == "cart" and path == "/cart":
        if method == "GET":
            return 200, {"items": int(redis(env["REDIS_URL"], "GET", "cart:items") or 0)}
        if method == "POST":
            return 200, {"items": int(redis(env["REDIS_URL"], "INCR", "cart:items"))}

    if SERVICE == "checkout" and (method, path) == ("POST", "/checkout"):
        payment = call("POST", env["PAYMENTS_URL"] + "/charge", {"amount": 12.0})
        order_id = redis(env["DATABASE_URL"], "INCR", "orders:last_id")
        return 200, {"order_id": int(order_id), "payment_id": payment["payment_id"]}

    if SERVICE == "frontend":
        if (method, path) == ("GET", "/"):
            products = call("GET", env["CATALOG_URL"] + "/products")["products"]
            cart = call("GET", env["CART_URL"] + "/cart")
            return 200, {"products": len(products), "cart_items": cart["items"]}
        if (method, path) == ("POST", "/cart"):
            return 200, call("POST", env["CART_URL"] + "/cart")
        if (method, path) == ("POST", "/checkout"):
            return 200, call("POST", env["CHECKOUT_URL"] + "/checkout", timeout=4)

    return 404, {"error": f"no route {method} {path}"}


class Handler(BaseHTTPRequestHandler):
    server_version = f"shop-{SERVICE}"

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def dispatch(self, method):
        started = time.monotonic()
        path = self.path.split("?", 1)[0]
        if method == "GET" and path in QUIET_PATHS:
            return self.reply(200, {"status": "ok"})
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        try:
            status, payload = handle(method, path)
        except UpstreamError as e:
            status, payload = 502, {"error": str(e)}
            log("ERROR", f"{method} {path}: {e}")
        self.reply(status, payload)
        log("INFO", f"{method} {path} {status} {(time.monotonic() - started) * 1000:.0f}ms")

    def reply(self, status, payload):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


def price_sync(url):
    """cart's optional background job: refresh prices from a pricing service.

    Failures are logged and retried; they never affect cart requests.
    """
    interval = float(os.environ.get("PRICE_SYNC_INTERVAL_SECONDS", "15"))
    while True:
        time.sleep(interval)
        try:
            call("GET", url + "/prices", timeout=2)
        except UpstreamError as e:
            log("ERROR", f"price sync failed, will retry in {interval:g}s: {e}")


def loadgen():
    """Steady background traffic: browse every tick, add to cart and check out every fifth."""
    base = os.environ["FRONTEND_URL"]
    interval = float(os.environ.get("INTERVAL_SECONDS", "2"))
    log("INFO", f"sending traffic to {base} every {interval:g}s")
    tick = sent = failed = 0
    while True:
        tick += 1
        steps = [("GET", "/")]
        if tick % 5 == 0:
            steps += [("POST", "/cart"), ("POST", "/checkout")]
        for method, path in steps:
            sent += 1
            try:
                call(method, base + path, timeout=5)
            except UpstreamError as e:
                failed += 1
                log("WARN", str(e))
        if tick % 30 == 0:
            log("INFO", f"sent {sent} requests in the last minute, {failed} failed")
            sent = failed = 0
        time.sleep(interval)


def main():
    # PID 1 ignores SIGTERM unless a handler is installed; without this every
    # pod waits out the full grace period on delete.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))

    if SERVICE not in REQUIRED:
        log("FATAL", f"SERVICE must be one of {', '.join(REQUIRED)}, got {SERVICE!r}")
        sys.exit(2)
    log("INFO", "starting")
    if os.environ.get("PROMO_BANNER"):
        log("INFO", f"promo banner: {os.environ['PROMO_BANNER']}")
    for name in REQUIRED[SERVICE]:
        if not os.environ.get(name):
            log("FATAL", f"{name} is not set")
            sys.exit(1)

    if SERVICE == "loadgen":
        loadgen()
        return
    if SERVICE == "cart" and os.environ.get("PRICE_SYNC_URL"):
        threading.Thread(target=price_sync, args=(os.environ["PRICE_SYNC_URL"],), daemon=True).start()
    server = ThreadingHTTPServer(("", PORT), Handler)
    log("INFO", f"listening on :{PORT}")
    server.serve_forever()


if __name__ == "__main__":
    main()
