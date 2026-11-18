// Scenario runner for the topology page's buttons.
//
// A loopback-only helper on your machine. The page (served from the cluster at
// 127.0.0.1:8090) calls it to run exactly two things, the same commands you
// would type:
//
//     make break SCENARIO=<id>     set up one fault scenario
//     make reset-shop app          restore the healthy shop
//
// It uses the project's admin kubeconfig through make, so it is locked down:
// it listens on 127.0.0.1 only, checks the Host header, and answers only
// requests whose Origin is the topology page. kubectl and curl send no Origin,
// so nothing in the cluster can drive it. Scenario ids must match a folder
// name; nothing from a request reaches a shell. Answer keys (expected.json)
// are never served.
//
// Run with `make runner` and leave it in a terminal.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const ROOT = resolve(import.meta.dirname, "..");
const PORT = Number(process.env.RUNNER_PORT ?? "8091");
const VIZ_PORT = process.env.VIZ_PORT ?? "8090";
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${VIZ_PORT}`, `http://localhost:${VIZ_PORT}`]);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const JOB_TIMEOUT = Number(process.env.RUNNER_JOB_TIMEOUT ?? "600");

const ANSI = /\x1b\[[0-9;]*m/g;
// Log line fragment -> phase shown on the page. First match wins.
const PHASES: [string, string][] = [
  ["docker build", "Building images"],
  ["k3d image import", "Importing images"],
  ["delete namespace shop", "Resetting the namespace"],
  ["apply -k scenarios/", "Applying the scenario"],
  ["apply -k app/k8s", "Deploying the shop"],
  ["bringing up the rest of the shop", "Bringing up the shop"],
  ["rollout status", "Bringing up the shop"],
  ["starting traffic", "Starting traffic"],
  ["app/traffic/loadgen.yaml", "Starting traffic"],
  ["waiting for:", "Waiting for the fault"],
  ["letting traffic run", "Letting traffic run"],
];

type Scenario = { id: string; title: string; alert: string };
type Phase = { name: string; started: number; seconds: number | null };
type Job = {
  id: number;
  action: "break" | "reset";
  scenario: string | null;
  title: string;
  state: "running" | "ready" | "failed";
  started: number;
  finished: number | null;
  exit_code: number | null;
  phase: string | null;
  phases: Phase[];
  last_line: string;
  error: string | null;
  log: string[];
  killed?: string;
};

let job: Job | null = null; // the current or most recent job
let child: ChildProcess | null = null; // its process, while running
let nextId = 1;

/** id, title and alert of every scenario folder. Never the answer key. */
function scenarios(): Scenario[] {
  const base = join(ROOT, "scenarios");
  const out: Scenario[] = [];
  for (const name of readdirSync(base).sort()) {
    const folder = join(base, name);
    if (!existsSync(join(folder, "kustomization.yaml"))) continue;
    let title = name;
    let alert = "";
    try {
      title = (JSON.parse(readFileSync(join(folder, "expected.json"), "utf8")) as { title?: string }).title || name;
      alert = readFileSync(join(folder, "alert.txt"), "utf8").trim();
    } catch {
      title = name;
      alert = "";
    }
    out.push({ id: name, title, alert });
  }
  return out;
}

const now = () => Math.round(Date.now() / 100) / 10;

function setPhase(j: Job, name: string): void {
  if (j.phase === name) return;
  const t = now();
  const last = j.phases.at(-1);
  if (last) last.seconds = Math.round((t - last.started) * 10) / 10;
  j.phases.push({ name, started: t, seconds: null });
  j.phase = name;
}

function finish(j: Job, state: "ready" | "failed", error: string | null = null): void {
  const t = now();
  const last = j.phases.at(-1);
  if (last && last.seconds === null) last.seconds = Math.round((t - last.started) * 10) / 10;
  Object.assign(j, { state, finished: t, error });
  console.log(
    `runner: job ${j.id} ${j.action} ${j.scenario ?? ""} -> ${state} in ${(t - j.started).toFixed(0)}s` + (error ? ` (${error})` : ""),
  );
}

function kill(proc: ChildProcess, reason?: string): void {
  if (job && child === proc) job.killed = reason ?? `timed out after ${JOB_TIMEOUT}s`;
  try {
    if (proc.pid) process.kill(-proc.pid, "SIGTERM"); // the whole process group
  } catch {
    // already gone
  }
}

function run(j: Job, argv: string[]): void {
  // Its own process group, so we can stop make and everything it started.
  const proc = spawn(argv[0]!, argv.slice(1), { cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  child = proc;
  const timer = setTimeout(() => kill(proc), JOB_TIMEOUT * 1000);
  const onLine = (raw: string) => {
    const line = raw.replace(ANSI, "").trimEnd().replaceAll(ROOT + "/", "").replaceAll(ROOT, ".");
    if (!line) return;
    j.log.push(line);
    if (j.log.length > 300) j.log.shift();
    j.last_line = line;
    const lowered = line.toLowerCase();
    const hit = PHASES.find(([fragment]) => lowered.includes(fragment));
    if (hit) setPhase(j, hit[1]);
  };
  createInterface({ input: proc.stdout! }).on("line", onLine);
  createInterface({ input: proc.stderr! }).on("line", onLine);
  proc.on("error", (e) => {
    j.log.push(`could not start ${argv[0]}: ${e.message}`);
  });
  proc.on("close", (code, signal) => {
    clearTimeout(timer);
    child = null;
    j.exit_code = code ?? (signal ? -constants.signals[signal] : null);
    if (j.killed) finish(j, "failed", j.killed);
    else if (code === 0) finish(j, "ready");
    else if (signal) finish(j, "failed", `The setup was stopped before it finished (signal ${constants.signals[signal]}).`);
    else {
      // The most specific line: our own timeouts, kubectl errors. Skip
      // make's "*** [target] Error 1" echoes, which say nothing.
      const useful = j.log.filter((l) => !l.startsWith("make")).reverse();
      const failure =
        useful.find((l) => l.includes("timed out") || l.includes("did not finish")) ??
        useful.find((l) => l.toLowerCase().includes("error"));
      finish(j, "failed", failure ?? `The setup exited with code ${code}.`);
    }
  });
}

/** Start a job, or return an error string. */
function start(action: "break" | "reset", scenario: string | null = null): string | null {
  if (job?.state === "running") return "busy";
  let argv: string[];
  let title: string;
  if (action === "break") {
    const known = scenarios().find((s) => s.id === scenario);
    if (!known) return "unknown scenario";
    argv = ["make", "--no-print-directory", "break", `SCENARIO=${known.id}`];
    title = known.title;
  } else {
    argv = ["make", "--no-print-directory", "reset-shop", "app"];
    scenario = null;
    title = "Healthy shop";
  }
  job = {
    id: nextId++,
    action,
    scenario,
    title,
    state: "running",
    started: now(),
    finished: null,
    exit_code: null,
    phase: null,
    phases: [],
    last_line: "",
    error: null,
    log: [],
  };
  console.log(`runner: job ${job.id} ${action} ${scenario ?? ""}`);
  run(job, argv);
  return null;
}

function jobView(): Record<string, unknown> | null {
  if (!job) return null;
  const { log, killed: _killed, ...view } = job;
  return { ...view, phases: view.phases.map((p) => ({ ...p })), log_tail: log.slice(-25) };
}

function send(res: ServerResponse, status: number, payload: unknown, origin?: string, extra: Record<string, string> = {}): void {
  const headers: Record<string, string> = { "Cache-Control": "no-store", Vary: "Origin", ...extra };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  if (status === 204) {
    res.writeHead(204, headers).end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, { ...headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }).end(body);
}

/** The allowed Origin, or null after sending a 403. */
function guard(req: IncomingMessage, res: ServerResponse): string | null {
  const origin = req.headers.origin;
  if (!ALLOWED_HOSTS.has(req.headers.host ?? "") || !origin || !ALLOWED_ORIGINS.has(origin)) {
    send(res, 403, { error: "forbidden" });
    return null;
  }
  return origin;
}

async function readBody(req: IncomingMessage, limit = 4096): Promise<string> {
  let body = "";
  for await (const chunk of req) {
    if (body.length < limit) body += String(chunk).slice(0, limit - body.length);
  }
  return body;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const origin = guard(req, res);
  if (!origin) return;
  const path = req.url ?? "";

  if (req.method === "OPTIONS") {
    return send(res, 204, null, origin, {
      "Access-Control-Allow-Methods": "GET, POST",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
    });
  }
  if (req.method === "GET") {
    if (path === "/api/scenarios") return send(res, 200, { scenarios: scenarios() }, origin);
    if (path === "/api/job") return send(res, 200, { job: jobView() }, origin);
    return send(res, 404, { error: "not found" }, origin);
  }
  if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, origin);

  // application/json forces a CORS preflight, which only the page passes.
  if ((req.headers["content-type"] ?? "").split(";")[0]!.trim() !== "application/json") {
    return send(res, 415, { error: "expected application/json" }, origin);
  }
  let body: unknown;
  try {
    body = JSON.parse((await readBody(req)) || "{}");
  } catch {
    return send(res, 400, { error: "invalid JSON" }, origin);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return send(res, 400, { error: "invalid JSON" }, origin);

  let error: string | null;
  if (path === "/api/run") error = start("break", String((body as { scenario?: unknown }).scenario ?? ""));
  else if (path === "/api/reset") error = start("reset");
  else return send(res, 404, { error: "not found" }, origin);

  if (error === "busy") return send(res, 409, { error: "another job is running", job: jobView() }, origin);
  if (error) return send(res, 400, { error }, origin);
  send(res, 202, { job: jobView() }, origin);
}

function shutdown(): void {
  if (child) kill(child, "runner stopped");
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

createServer((req, res) => {
  handle(req, res).catch((e: unknown) => {
    console.error(`runner: ${req.method} ${req.url} failed: ${(e as Error).message}`);
    if (!res.headersSent) send(res, 500, { error: "internal error" });
  });
}).listen(PORT, "127.0.0.1", () => {
  console.log(`runner: listening on http://127.0.0.1:${PORT} for the page at http://127.0.0.1:${VIZ_PORT}`);
  console.log("runner: leave this running; Ctrl-C stops it and any job in progress");
});
