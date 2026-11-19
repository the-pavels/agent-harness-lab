// Scenario runner for the topology page's buttons.
//
// A loopback-only helper on your machine. The page (served from the cluster at
// 127.0.0.1:8090) calls it to run exactly three things, the same commands you
// would type:
//
//     make break SCENARIO=<id>     set up one fault scenario
//     make reset-shop app          restore the healthy shop
//     make eval SCENARIO=<id> ...  let the harness investigate it, once
//
// It uses the project's admin kubeconfig through make, so it is locked down:
// it listens on 127.0.0.1 only, checks the Host header, and answers only
// requests whose Origin is the topology page. kubectl and curl send no Origin,
// so nothing in the cluster can drive it (and the harness's sandbox can't reach
// the host at all). Scenario ids must match a folder name, the variant and
// model come from fixed lists, and nothing from a request reaches a shell.
//
// Answer keys (expected.json) are never served as such. Once an investigation
// has finished, its grade is shown, and the grade's details name the expected
// answer.
//
// Run with `make runner` and leave it in a terminal.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  breakArgv,
  gatewayKeyState,
  investigateArgv,
  isModelChoice,
  isVariant,
  MODEL_NAMES,
  readEvents,
  readOutcome,
  resetArgv,
  SAFE_ID,
  trialDir,
  type Argv,
  type ModelChoice,
  type Variant,
} from "./lib.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PORT = Number(process.env.RUNNER_PORT ?? "8091");
const VIZ_PORT = process.env.VIZ_PORT ?? "8090";
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${VIZ_PORT}`, `http://localhost:${VIZ_PORT}`]);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const JOB_TIMEOUT = Number(process.env.RUNNER_JOB_TIMEOUT ?? "600");
// Investigations from the page go here, never to runs/ (that's for eval results).
const INVESTIGATIONS = join(ROOT, "investigations");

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
type Plan = { variant: Variant; model: ModelChoice };
type Job = {
  id: number;
  action: "break" | "reset" | "investigate";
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
  // break: an investigation to start once the scenario is ready
  then?: Plan;
  // investigate
  plan?: Plan;
  resultsDir?: string;
};

let job: Job | null = null; // the current or most recent job
let investigation: Job | null = null; // the most recent investigation, kept after other jobs
let child: ChildProcess | null = null; // its process, while running
// Ids keep growing across restarts of the runner (they start at the current
// time in seconds), so a page left open never mistakes a new job for an old one.
let nextId = Math.floor(Date.now() / 1000);

/** id, title and alert of every scenario folder. Never the answer key. */
function scenarios(): Scenario[] {
  const base = join(ROOT, "scenarios");
  const out: Scenario[] = [];
  for (const name of readdirSync(base).sort()) {
    const folder = join(base, name);
    if (!SAFE_ID.test(name) || !existsSync(join(folder, "kustomization.yaml"))) continue;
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

// ---------------------------------------------------------------------------
// The sandbox and the model gateway, checked in the background (docker is slow
// to answer, and the page polls often).

const gateway = { checked: 0, sandbox: false, key: "unknown" as "loaded" | "missing" | "unknown" };

function docker(args: string[]): Promise<string | null> {
  return new Promise((done) => {
    execFile("docker", args, { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => done(error ? null : stdout + stderr));
  });
}

async function refreshGateway(): Promise<void> {
  if (Date.now() - gateway.checked < 5000) return;
  gateway.checked = Date.now();
  const running = (await docker(["inspect", "-f", "{{.State.Running}}", "harness-egress"]))?.trim() === "true";
  gateway.sandbox = running;
  gateway.key = running ? gatewayKeyState((await docker(["logs", "harness-egress"])) ?? "") : "unknown";
}

// Both models run the harness in the sandbox; Claude also needs the key.
function modelAvailable(model: ModelChoice): boolean {
  return gateway.sandbox && (model === "scripted" || gateway.key === "loaded");
}

function unavailable(model: ModelChoice): string {
  if (!gateway.sandbox) return "The sandbox isn't running: run make sandbox";
  return model === "claude" ? "Claude needs the API key: add it to .env and run make sandbox" : "unavailable";
}

function statusView(): Record<string, unknown> {
  void refreshGateway();
  return {
    sandbox: gateway.sandbox,
    key: gateway.key === "loaded",
    models: Object.entries(MODEL_NAMES).map(([id, name]) => ({ id, name, available: modelAvailable(id as ModelChoice) })),
  };
}

// ---------------------------------------------------------------------------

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
  if (state === "ready" && j.action === "break" && j.then && j.scenario) {
    const error = start("investigate", j.scenario, j.then);
    if (error) console.log(`runner: couldn't start the investigation: ${error}`);
  }
}

function kill(proc: ChildProcess, reason?: string): void {
  if (job && child === proc) job.killed = reason ?? `timed out after ${JOB_TIMEOUT}s`;
  try {
    if (proc.pid) process.kill(-proc.pid, "SIGTERM"); // the whole process group
  } catch {
    // already gone
  }
}

/** The most specific failure line: our own messages, timeouts, kubectl errors. */
function failureLine(j: Job, code: number | null): string {
  // Skip make's "*** [target] Error 1" echoes, which say nothing.
  const useful = j.log.filter((l) => !l.startsWith("make")).reverse();
  return (
    useful.find((l) => l.startsWith("eval: ") || l.startsWith("harness: ")) ??
    useful.find((l) => l.includes("timed out") || l.includes("did not finish")) ??
    useful.find((l) => l.toLowerCase().includes("error")) ??
    `The command exited with code ${code}.`
  );
}

function run(j: Job, argv: Argv): void {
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
    if (hit && j.action !== "investigate") setPhase(j, hit[1]);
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
    if (j.action === "investigate") {
      // make eval exits 1 when the answer fails its grade: that's a finished
      // investigation. Without a result, the harness never got to the end.
      if (j.killed) finish(j, "failed", j.killed);
      else if (j.resultsDir && readOutcome(j.resultsDir)) finish(j, "ready");
      else finish(j, "failed", failureLine(j, code));
      return;
    }
    if (j.killed) finish(j, "failed", j.killed);
    else if (code === 0) finish(j, "ready");
    else if (signal) finish(j, "failed", `The setup was stopped before it finished (signal ${constants.signals[signal]}).`);
    else finish(j, "failed", failureLine(j, code));
  });
}

/** Start a job, or return an error string. */
function start(action: Job["action"], scenario: string | null = null, plan?: Plan): string | null {
  if (job?.state === "running") return "busy";
  const known = scenarios();
  const ids = known.map((s) => s.id);
  let argv: Argv | null;
  let title: string;
  let resultsDir: string | undefined;
  if (action === "break") {
    argv = breakArgv(scenario ?? "", ids);
    if (!argv) return "unknown scenario";
    title = known.find((s) => s.id === scenario)!.title;
  } else if (action === "investigate") {
    if (!plan) return "no plan";
    if (!modelAvailable(plan.model)) return unavailable(plan.model);
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
    resultsDir = join(INVESTIGATIONS, `${stamp}-${nextId}`);
    argv = investigateArgv({ scenario: scenario ?? "", variant: plan.variant, model: plan.model, resultsDir }, ids);
    if (!argv) return "unknown scenario";
    mkdirSync(resultsDir, { recursive: true });
    title = known.find((s) => s.id === scenario)!.title;
  } else {
    argv = resetArgv();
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
    ...(action === "break" && plan ? { then: plan } : {}),
    ...(action === "investigate" ? { plan, resultsDir } : {}),
  };
  if (action === "investigate") {
    investigation = job;
    setPhase(job, "Preparing the sandbox");
  }
  console.log(`runner: job ${job.id} ${action} ${scenario ?? ""}${plan ? ` (variant ${plan.variant}, ${plan.model})` : ""}`);
  run(job, argv);
  return null;
}

function planView(plan: Plan | undefined): Record<string, unknown> | null {
  return plan ? { variant: plan.variant, model: plan.model, model_name: MODEL_NAMES[plan.model] } : null;
}

function jobView(j: Job | null = job): Record<string, unknown> | null {
  if (!j) return null;
  const { log, killed: _killed, resultsDir, then, plan, ...view } = j;
  if (j.action === "investigate" && j.state === "running" && resultsDir) {
    const trial = trialDir(resultsDir);
    if (trial && existsSync(join(trial, "transcript.jsonl"))) setPhase(j, "Investigating");
    view.phase = j.phase;
  }
  return { ...view, phases: j.phases.map((p) => ({ ...p })), log_tail: log.slice(-25), then: planView(then), plan: planView(plan) };
}

function investigationView(since: number): Record<string, unknown> | null {
  const j = investigation;
  if (!j?.resultsDir) return null;
  const trial = trialDir(j.resultsDir);
  const { events, total } = trial ? readEvents(join(trial, "transcript.jsonl"), since) : { events: [], total: 0 };
  const outcome = j.state === "running" ? null : readOutcome(j.resultsDir);
  return {
    ...jobView(j),
    since,
    total,
    events,
    result: outcome?.result ?? null,
    grade: outcome?.grade ?? null,
    cost_usd: outcome?.costUsd ?? null,
  };
}

// ---------------------------------------------------------------------------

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

function parsePlan(value: unknown): Plan | null | "invalid" {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object") return "invalid";
  const { variant, model } = value as { variant?: unknown; model?: unknown };
  return isVariant(variant) && isModelChoice(model) ? { variant, model } : "invalid";
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const origin = guard(req, res);
  if (!origin) return;
  const url = new URL(req.url ?? "/", "http://runner");
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    return send(res, 204, null, origin, {
      "Access-Control-Allow-Methods": "GET, POST",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
    });
  }
  if (req.method === "GET") {
    if (path === "/api/scenarios") return send(res, 200, { scenarios: scenarios() }, origin);
    if (path === "/api/job") return send(res, 200, { job: jobView(), status: statusView() }, origin);
    if (path === "/api/investigation") {
      const since = Math.max(0, Math.floor(Number(url.searchParams.get("since") ?? "0")) || 0);
      return send(res, 200, { investigation: investigationView(since) }, origin);
    }
    return send(res, 404, { error: "not found" }, origin);
  }
  if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, origin);

  // application/json forces a CORS preflight, which only the page passes.
  if ((req.headers["content-type"] ?? "").split(";")[0]!.trim() !== "application/json") {
    return send(res, 415, { error: "expected application/json" }, origin);
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse((await readBody(req)) || "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return send(res, 400, { error: "invalid JSON" }, origin);
  }

  let error: string | null;
  if (path === "/api/run") {
    const then = parsePlan(body.investigate);
    if (then === "invalid") return send(res, 400, { error: "invalid investigation settings" }, origin);
    await refreshGateway();
    if (then && !modelAvailable(then.model)) return send(res, 400, { error: unavailable(then.model) }, origin);
    error = start("break", String(body.scenario ?? ""), then ?? undefined);
  } else if (path === "/api/investigate") {
    const plan = parsePlan(body);
    if (!plan || plan === "invalid") return send(res, 400, { error: "invalid investigation settings" }, origin);
    await refreshGateway();
    error = start("investigate", String(body.scenario ?? ""), plan);
  } else if (path === "/api/reset") {
    error = start("reset");
  } else if (path === "/api/cancel") {
    if (job?.state !== "running" || !child) return send(res, 409, { error: "nothing is running" }, origin);
    kill(child, job.action === "investigate" ? "Stopped from the page." : "The setup was stopped from the page.");
    return send(res, 202, { job: jobView() }, origin);
  } else return send(res, 404, { error: "not found" }, origin);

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
  void refreshGateway();
});
