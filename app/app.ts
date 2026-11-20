// The demo shop: one small HTTP service that can play any of six roles.
//
// The role comes from the SERVICE environment variable, so one image backs
// every workload. Node built-ins only: the image has no package.json.
//
// Each role reads its dependencies from required environment variables and
// exits with a clear message if one is missing. It never exits because a
// dependency is down: that request fails with a 502 and a log line, and the
// next one retries.
import { writeSync } from "node:fs";
import { createServer, request, type ServerResponse } from "node:http";
import { connect } from "node:net";

const SERVICE = process.env.SERVICE ?? "";
const PORT = Number(process.env.PORT ?? "8080");
// LOG_LEVEL=debug: a steady stream of DEBUG lines plus one per outgoing call,
// like a service left in debug mode in production. Off unless set.
const DEBUG = process.env.LOG_LEVEL === "debug";

const REQUIRED: Record<string, string[]> = {
  frontend: ["CATALOG_URL", "CART_URL", "CHECKOUT_URL"],
  catalog: [],
  cart: ["REDIS_URL"],
  checkout: ["DATABASE_URL", "PAYMENTS_URL"],
  payments: [],
  loadgen: ["FRONTEND_URL"],
};

const PRODUCTS = [
  { id: "mug", name: "Coffee mug", price: 12.0 },
  { id: "tee", name: "T-shirt", price: 25.0 },
  { id: "cap", name: "Cap", price: 18.0 },
  { id: "sticker", name: "Sticker pack", price: 4.0 },
];

// Probe and metrics endpoints are neither logged nor counted, so logs and
// counters show only real traffic.
const QUIET_PATHS = new Set(["/healthz", "/readyz", "/metrics"]);

/** Responses served, by status code: what the simulator's alert rules read from GET /metrics. */
const responses = new Map<number, number>();

function metrics(): string {
  const lines = [
    "# HELP http_requests_total Requests served, by status code. Probes and scrapes are not counted.",
    "# TYPE http_requests_total counter",
  ];
  for (const [code, n] of [...responses].sort((a, b) => a[0] - b[0])) lines.push(`http_requests_total{code="${code}"} ${n}`);
  return lines.join("\n") + "\n";
}

function count(status: number): void {
  responses.set(status, (responses.get(status) ?? 0) + 1);
}

/** One line per event, written synchronously so nothing is lost on exit. */
function log(level: string, message: string): void {
  const stamp = new Date().toISOString().slice(0, 19) + "Z";
  const line = Buffer.from(`${stamp} ${level.padEnd(5)} ${SERVICE}: ${message}\n`);
  for (let written = 0, tries = 0; written < line.length && tries < 100; tries++) {
    try {
      written += writeSync(1, line, written);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN") return;
    }
  }
}

class UpstreamError extends Error {}

/** Short, readable reasons for network errors ("Connection refused", not "connect ECONNREFUSED 10.43.0.7:80"). */
function reason(e: unknown): string {
  const err = e as NodeJS.ErrnoException;
  switch (err.code) {
    case "ECONNREFUSED":
      return "Connection refused";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "Name does not resolve";
    case "ECONNRESET":
      return "Connection reset by peer";
    case "EHOSTUNREACH":
      return "Host is unreachable";
    default:
      return err.message;
  }
}

/** One HTTP call on a fresh connection: connection pooling would pin traffic to one replica. */
function call(method: string, url: string, body?: unknown, timeoutMs = 2000): Promise<any> {
  if (DEBUG) log("DEBUG", `${method} ${url}: sending`);
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(url, { method, agent: false, headers: { "Content-Type": "application/json" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("error", (e) => reject(new UpstreamError(`${method} ${url} failed: ${reason(e)}`)));
      res.on("end", () => {
        clearTimeout(timer);
        const status = res.statusCode ?? 0;
        if (status >= 400) return reject(new UpstreamError(`${method} ${url} returned ${status}`));
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new UpstreamError(`${method} ${url} returned invalid JSON`));
        }
      });
    });
    // A whole-request deadline; destroying the request is what actually stops it.
    const timer = setTimeout(() => req.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT_HARNESS" })), timeoutMs);
    req.on("error", (e) => {
      clearTimeout(timer);
      reject(new UpstreamError(`${method} ${url} failed: ${(e as NodeJS.ErrnoException).code === "ETIMEDOUT_HARNESS" ? "timed out" : reason(e)}`));
    });
    req.end(data);
  });
}

/** Send one command to Redis and return its reply. Enough RESP for GET and INCR. */
function redis(url: string, ...args: (string | number)[]): Promise<string | null> {
  const target = new URL(url);
  const host = target.hostname;
  const port = Number(target.port || 6379);
  if (DEBUG) log("DEBUG", `redis ${host}:${port}: ${args[0]}`);
  const parts = args.map((a) => Buffer.from(String(a)));
  const payload = Buffer.concat([
    Buffer.from(`*${parts.length}\r\n`),
    ...parts.flatMap((p) => [Buffer.from(`$${p.length}\r\n`), p, Buffer.from("\r\n")]),
  ]);
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let done = false;
    const settle = (fn: () => void) => {
      if (done) return;
      done = true;
      socket.destroy();
      fn();
    };
    const socket = connect({ host, port });
    socket.setTimeout(2000, () => settle(() => reject(new UpstreamError(`redis ${host}:${port} failed: timed out`))));
    socket.on("connect", () => socket.write(payload));
    socket.on("error", (e) => settle(() => reject(new UpstreamError(`redis ${host}:${port} failed: ${reason(e)}`))));
    socket.on("close", () => settle(() => reject(new UpstreamError(`redis ${host}:${port} closed the connection`))));
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n");
      if (end < 0) return;
      const line = buffer.subarray(0, end).toString("utf8");
      const kind = line[0];
      if (kind === "$") {
        const size = Number(line.slice(1));
        if (size < 0) return settle(() => resolve(null));
        if (buffer.length < end + 2 + size + 2) return; // wait for the rest
        return settle(() => resolve(buffer.subarray(end + 2, end + 2 + size).toString("utf8")));
      }
      if (kind === "-") return settle(() => reject(new UpstreamError(`redis ${host}:${port} error: ${line.slice(1)}`)));
      settle(() => resolve(line.slice(1)));
    });
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const env = (name: string) => process.env[name] ?? "";

/** Status and payload for one request to this role. */
async function handle(method: string, path: string): Promise<[number, unknown]> {
  if (SERVICE === "catalog" && method === "GET" && path === "/products") return [200, { products: PRODUCTS }];

  if (SERVICE === "payments" && method === "POST" && path === "/charge") {
    await sleep(10 + Math.random() * 40);
    const id = Math.floor(Math.random() * 16 ** 8).toString(16).padStart(8, "0");
    return [200, { status: "approved", payment_id: `pay_${id}` }];
  }

  if (SERVICE === "cart" && path === "/cart") {
    if (method === "GET") return [200, { items: parseInt((await redis(env("REDIS_URL"), "GET", "cart:items")) || "0", 10) }];
    if (method === "POST") return [200, { items: parseInt((await redis(env("REDIS_URL"), "INCR", "cart:items")) ?? "0", 10) }];
  }

  if (SERVICE === "checkout" && method === "POST" && path === "/checkout") {
    const payment = await call("POST", env("PAYMENTS_URL") + "/charge", { amount: 12.0 });
    const orderId = await redis(env("DATABASE_URL"), "INCR", "orders:last_id");
    return [200, { order_id: parseInt(orderId ?? "0", 10), payment_id: payment.payment_id }];
  }

  if (SERVICE === "frontend") {
    if (method === "GET" && path === "/") {
      const products = (await call("GET", env("CATALOG_URL") + "/products")).products;
      const cart = await call("GET", env("CART_URL") + "/cart");
      return [200, { products: products.length, cart_items: cart.items }];
    }
    if (method === "POST" && path === "/cart") return [200, await call("POST", env("CART_URL") + "/cart")];
    if (method === "POST" && path === "/checkout") return [200, await call("POST", env("CHECKOUT_URL") + "/checkout", undefined, 4000)];
  }

  return [404, { error: `no route ${method} ${path}` }];
}

function reply(res: ServerResponse, status: number, payload: unknown): void {
  const data = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }).end(data);
}

function serve(): void {
  const server = createServer(async (req, res) => {
    const started = performance.now();
    const method = req.method ?? "GET";
    const path = (req.url ?? "/").split("?", 1)[0]!;
    try {
      if (method === "GET" && path === "/metrics") {
        res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" }).end(metrics());
        return;
      }
      if (method === "GET" && QUIET_PATHS.has(path)) return reply(res, 200, { status: "ok" });
      for await (const _chunk of req); // read and drop any request body
      let status: number;
      let payload: unknown;
      try {
        [status, payload] = await handle(method, path);
      } catch (e) {
        if (!(e instanceof UpstreamError)) throw e;
        [status, payload] = [502, { error: e.message }];
        log("ERROR", `${method} ${path}: ${e.message}`);
      }
      reply(res, status, payload);
      count(status);
      log("INFO", `${method} ${path} ${status} ${Math.round(performance.now() - started)}ms`);
    } catch (e) {
      // A bug or a client that went away; never take the whole process down.
      log("ERROR", `${method} ${path}: ${(e as Error).message}`);
      if (!res.headersSent) {
        reply(res, 500, { error: "internal error" });
        count(500);
      }
    }
  });
  server.listen(PORT, () => log("INFO", `listening on :${PORT}`));
}

/** In debug mode: 20 lines a second of routine detail, true but useless for any incident. */
function debugChatter(): void {
  const every = 50;
  let last = performance.now();
  let n = 0;
  setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, Math.round(now - last - every));
    last = now;
    const m = process.memoryUsage();
    const lines = [
      `event loop lag ${lag}ms`,
      `heap used ${(m.heapUsed / 1e6).toFixed(1)}MB of ${(m.heapTotal / 1e6).toFixed(1)}MB`,
      `rss ${(m.rss / 1e6).toFixed(1)}MB`,
      `uptime ${Math.round(process.uptime())}s`,
      "config watch: no changes",
    ];
    log("DEBUG", lines[n++ % lines.length]!);
  }, every);
}

/** cart's optional background job: refresh prices from a pricing service. Failures never affect cart requests. */
async function priceSync(url: string): Promise<void> {
  const interval = Number(process.env.PRICE_SYNC_INTERVAL_SECONDS ?? "15");
  while (true) {
    await sleep(interval * 1000);
    try {
      await call("GET", url + "/prices", undefined, 2000);
    } catch (e) {
      log("ERROR", `price sync failed, will retry in ${interval}s: ${(e as Error).message}`);
    }
  }
}

/** Steady background traffic: browse every tick, add to cart and check out every fifth. */
async function loadgen(): Promise<void> {
  const base = env("FRONTEND_URL");
  const interval = Number(process.env.INTERVAL_SECONDS ?? "2");
  log("INFO", `sending traffic to ${base} every ${interval}s`);
  let tick = 0;
  let sent = 0;
  let failed = 0;
  while (true) {
    tick++;
    const steps: [string, string][] = [["GET", "/"]];
    if (tick % 5 === 0) steps.push(["POST", "/cart"], ["POST", "/checkout"]);
    for (const [method, path] of steps) {
      sent++;
      try {
        await call(method, base + path, undefined, 5000);
      } catch (e) {
        failed++;
        log("WARN", (e as Error).message);
      }
    }
    if (tick % 30 === 0) {
      log("INFO", `sent ${sent} requests in the last minute, ${failed} failed`);
      sent = failed = 0;
    }
    await sleep(interval * 1000);
  }
}

function main(): void {
  // PID 1 ignores SIGTERM unless a handler is installed; without this every
  // pod waits out the full grace period on delete.
  process.on("SIGTERM", () => process.exit(0));
  process.on("uncaughtException", (e) => log("ERROR", `unexpected error: ${e.message}`));
  process.on("unhandledRejection", (e) => log("ERROR", `unexpected error: ${(e as Error)?.message ?? e}`));

  const required = Object.hasOwn(REQUIRED, SERVICE) ? REQUIRED[SERVICE] : undefined;
  if (!required) {
    log("FATAL", `SERVICE must be one of ${Object.keys(REQUIRED).join(", ")}, got '${SERVICE}'`);
    process.exit(2);
  }
  log("INFO", "starting");
  if (DEBUG) {
    log("INFO", "debug logging is on");
    debugChatter();
  }
  if (process.env.PROMO_BANNER) log("INFO", `promo banner: ${process.env.PROMO_BANNER}`);
  for (const name of required) {
    if (!process.env[name]) {
      log("FATAL", `${name} is not set`);
      process.exit(1);
    }
  }

  if (SERVICE === "loadgen") {
    void loadgen();
    return;
  }
  if (SERVICE === "cart" && process.env.PRICE_SYNC_URL) void priceSync(process.env.PRICE_SYNC_URL);
  serve();
}

main();
