// Live topology of one namespace, read from the Kubernetes API only.
//
// Runs in its own namespace as a ServiceAccount bound to `view` in the watched
// namespace. It never sends traffic to the app, so whether it runs has no
// effect on the logs and events the investigator reads.
//
// Node built-ins only: the image has no package.json and no node_modules.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { join } from "node:path";
import { build, type Raw } from "./build.ts";

const NAMESPACE = process.env.WATCH_NAMESPACE ?? "shop";
const PORT = Number(process.env.PORT ?? "8080");
const POLL_SECONDS = Number(process.env.POLL_SECONDS ?? "2");
const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
const API_HOST = "kubernetes.default.svc";
const INDEX = join(import.meta.dirname, "static", "index.html");

class ApiError extends Error {
  readonly status: number | null;
  constructor(status: number | null, message: string) {
    super(message);
    this.status = status;
  }
}

type Scenario = { id: string; title: string; alert: string };
let state: Record<string, unknown> = { ok: false, error: "starting up", namespace: NAMESPACE, updated: null };

const stamp = () => new Date().toISOString().slice(0, 19) + "Z";

function apiGet(path: string): Promise<any> {
  // Re-read every call: the token rotates.
  const token = readFileSync(join(SA_DIR, "token"), "utf8").trim();
  const ca = readFileSync(join(SA_DIR, "ca.crt"));
  return new Promise((resolve, reject) => {
    const req = request(
      { host: API_HOST, path, ca, headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, timeout: 5000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", (e) => reject(new ApiError(null, `Kubernetes API unreachable: ${e.message}`)));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status >= 400) return reject(new ApiError(status, `GET ${path} returned ${status}`));
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new ApiError(status, `GET ${path} returned invalid JSON`));
          }
        });
      },
    );
    // The timeout only emits an event; the request has to be destroyed by hand.
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e) => reject(new ApiError(null, `Kubernetes API unreachable: ${e.message}`)));
    req.end();
  });
}

async function collect() {
  const ns = NAMESPACE;
  try {
    await apiGet(`/api/v1/namespaces/${ns}`);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
      // The viz RoleBinding lives in the namespace, so a missing or
      // freshly reset namespace shows up as 403, not 404.
      throw new ApiError(e.status, `namespace ${ns} is missing or being reset (no read access yet)`);
    }
    throw e;
  }
  const paths: Record<keyof Raw, string> = {
    deployments: `/apis/apps/v1/namespaces/${ns}/deployments`,
    statefulsets: `/apis/apps/v1/namespaces/${ns}/statefulsets`,
    pods: `/api/v1/namespaces/${ns}/pods`,
    services: `/api/v1/namespaces/${ns}/services`,
    slices: `/apis/discovery.k8s.io/v1/namespaces/${ns}/endpointslices`,
    pvcs: `/api/v1/namespaces/${ns}/persistentvolumeclaims`,
    events: `/api/v1/namespaces/${ns}/events`,
  };
  const raw: Partial<Raw> = {};
  for (const [key, path] of Object.entries(paths) as [keyof Raw, string][]) {
    raw[key] = (await apiGet(path)).items;
  }
  return build(raw as Raw);
}

/** The label `make break` writes to a ConfigMap in viz's own namespace, if any. */
async function scenario(): Promise<Scenario | null> {
  try {
    const own = readFileSync(join(SA_DIR, "namespace"), "utf8").trim();
    const data = (await apiGet(`/api/v1/namespaces/${own}/configmaps/scenario`)).data ?? {};
    return { id: data.id ?? "", title: data.title ?? "", alert: (data.alert ?? "").trim() };
  } catch {
    return null;
  }
}

async function pollForever(): Promise<never> {
  while (true) {
    let next: Record<string, unknown>;
    try {
      next = { ok: true, ...(await collect()) };
    } catch (e) {
      // Keep serving whatever the API returns.
      next = { ok: false, error: e instanceof ApiError ? e.message : `${(e as Error).name}: ${(e as Error).message}` };
    }
    next.scenario = await scenario();
    next.namespace = NAMESPACE;
    next.updated = stamp();
    state = next;
    await new Promise((r) => setTimeout(r, POLL_SECONDS * 1000));
  }
}

const server = createServer((req, res) => {
  try {
    const path = (req.url ?? "/").split("?", 1)[0];
    let body: string | Buffer;
    let contentType: string;
    if (path === "/api/state") {
      // The state names the active scenario, i.e. the answer. The NodePort
      // is reachable from anything on the cluster network, and kubectl
      // (`--server ... get --raw`) cannot send custom headers, so the page
      // sends one and everything else is turned away.
      if (req.headers["x-topology-page"] !== "1") {
        res.writeHead(403, { "Content-Type": "text/plain" }).end("forbidden\n");
        return;
      }
      body = JSON.stringify(state);
      contentType = "application/json";
    } else if (path === "/healthz") {
      body = "ok";
      contentType = "text/plain";
    } else if (path === "/" || path === "/index.html") {
      body = readFileSync(INDEX);
      contentType = "text/html; charset=utf-8";
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("not found\n");
      return;
    }
    res.writeHead(200, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" }).end(body);
  } catch (e) {
    console.error(`viz: ${req.method} ${req.url} failed: ${(e as Error).message}`);
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" }).end("internal error\n");
  }
});

process.on("SIGTERM", () => process.exit(0));
pollForever().catch((e: unknown) => {
  // Unreachable in practice: every error inside the loop is caught.
  console.error(`viz: poll loop stopped: ${(e as Error).message}`);
  process.exit(1);
});
server.listen(PORT, () => console.log(`viz: watching namespace ${NAMESPACE}, serving on :${PORT}`));
