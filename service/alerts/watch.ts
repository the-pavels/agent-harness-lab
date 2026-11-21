// Watches one namespace and reports alerts as they fire and resolve: the
// simulator's stand-in for Prometheus and Alertmanager. It reads with the
// admin kubeconfig, never the investigator's, and leaves nothing in the
// shop's logs, because the app neither logs nor counts GET /metrics.
//
//   node service/alerts/watch.ts                         print alerts as JSON lines until Ctrl-C
//   node service/alerts/watch.ts --seconds 90 --first    stop at the first alert that fires
//
// Exits 1 if --first is given and nothing fired in time.
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import { Engine, parseResponses, workloadsFrom, type Alert, type Sample, type Scrape } from "./rules.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const KUBECTL = join(ROOT, "bin/kubectl");
const KUBECONFIG = join(ROOT, ".kube/admin.yaml");
/** User-facing services whose request counters the rules read, by their pods' app label. */
export const SCRAPED = ["frontend"];
const APP_PORT = 8080;
export const INTERVAL_MS = 2000;

const run = promisify(execFile);

async function kubectl(args: string[]): Promise<string> {
  const { stdout } = await run(KUBECTL, args, {
    env: { KUBECONFIG, PATH: "/usr/bin:/bin" },
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/** One sample: every workload's ready count, and the request counters of each scraped service's pods. */
export async function collect(namespace: string): Promise<Sample> {
  const at = Date.now();
  const list = JSON.parse(await kubectl(["-n", namespace, "get", "deployments,statefulsets", "-o", "json"]));
  const scrapes: Record<string, Scrape[]> = {};
  for (const service of SCRAPED) {
    const pods: any[] = JSON.parse(await kubectl(["-n", namespace, "get", "pods", "-l", `app=${service}`, "-o", "json"])).items ?? [];
    const running = pods.filter((p) => p.status?.phase === "Running" && !p.metadata?.deletionTimestamp).map((p) => String(p.metadata.name));
    const results = await Promise.all(
      running.map(async (pod): Promise<Scrape | null> => {
        try {
          const text = await kubectl(["get", "--raw", `/api/v1/namespaces/${namespace}/pods/${pod}:${APP_PORT}/proxy/metrics`]);
          return { pod, responses: parseResponses(text) };
        } catch {
          return null; // not answering yet, or already gone: no sample from this pod
        }
      }),
    );
    scrapes[service] = results.filter((r): r is Scrape => r !== null);
  }
  return { at, namespace, workloads: workloadsFrom(list.items ?? []), scrapes };
}

/**
 * Samples the namespace every INTERVAL_MS and yields alerts as they fire and
 * resolve. A sample that can't be taken (the namespace is being reset, the API
 * is slow) is skipped and reported to onError; alert timers keep running.
 */
export async function* watch(o: { namespace: string; signal?: AbortSignal; onError?: (e: Error) => void }): AsyncGenerator<Alert> {
  const engine = new Engine();
  while (!o.signal?.aborted) {
    const started = Date.now();
    try {
      yield* engine.step(await collect(o.namespace));
    } catch (e) {
      o.onError?.(e as Error);
    }
    const wait = INTERVAL_MS - (Date.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      namespace: { type: "string", default: "shop" },
      seconds: { type: "string" },
      first: { type: "boolean", default: false },
    },
  });
  const seconds = values.seconds === undefined ? undefined : Number(values.seconds);
  if (seconds !== undefined && !(seconds > 0)) {
    console.error("watch: --seconds must be a positive number");
    process.exit(2);
  }
  const signal = seconds === undefined ? undefined : AbortSignal.timeout(seconds * 1000);
  let fired = false;
  for await (const alert of watch({ namespace: values.namespace, signal, onError: (e) => console.error(`watch: ${e.message.split("\n")[0]}`) })) {
    console.log(JSON.stringify(alert));
    if (alert.status === "firing") fired = true;
    if (fired && values.first) break;
  }
  process.exit(values.first && !fired ? 1 : 0);
}
