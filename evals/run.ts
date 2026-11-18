// Scenario evals: set up a scenario once, run k trials of the harness, grade each.
//
//   node evals/run.ts --scenario 01-bad-image --variant A --model fake:01-bad-image --trials 1
//   node evals/run.ts --scenario 01-bad-image --variant A --model anthropic:claude-opus-5-5 --effort medium
//
// Options:
//   --no-setup               use the cluster as it is (for example after the page's Scenarios menu)
//   --skip-scenario-check    don't require the active scenario to match (for negative tests)
//   --local                  run the harness as a process on this machine instead of in
//                            the sandbox container (scripted fake models only)
//   --results DIR            write results under DIR instead of runs/ (for checks whose
//                            results must not mix with real ones)
//
// The runner holds the admin kubeconfig; the harness it starts gets only the
// investigator's, and only the alert text, never expected.json. By default each
// trial runs in the sandbox (make sandbox): a container that reaches the API
// server and the model API through the egress proxy, and nothing else.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, createWriteStream } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import type { RunResult } from "../harness/loop.ts";
import { grade, NAMESPACE, type AuditEntry, type Expected } from "./grade.ts";

const ROOT = resolve(import.meta.dirname, "..");
const KUBECTL = join(ROOT, "bin/kubectl");
const ADMIN_KUBECONFIG = join(ROOT, ".kube/admin.yaml");
const INVESTIGATOR_KUBECONFIG = join(ROOT, ".kube/investigator.yaml");
const SANDBOX_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin",
  HOME: process.env.HOME ?? "/tmp", // docker reads its client config from here
  SANDBOX_KUBECONFIG: join(ROOT, ".kube/investigator-sandbox.yaml"),
  SANDBOX_NET: process.env.SANDBOX_NET ?? "harness-sandbox",
  HARNESS_IMAGE: process.env.HARNESS_IMAGE ?? "harness.test/harness:dev",
};

function fail(message: string): never {
  console.error(`eval: ${message}`);
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    scenario: { type: "string" },
    variant: { type: "string", default: "A" },
    model: { type: "string" },
    effort: { type: "string", default: "medium" },
    trials: { type: "string", default: "1" },
    "no-setup": { type: "boolean", default: false },
    "skip-scenario-check": { type: "boolean", default: false },
    local: { type: "boolean", default: false },
    results: { type: "string" },
  },
});
const scenario = values.scenario ?? fail("--scenario is required");
const model = values.model ?? fail("--model is required, for example fake:01-bad-image");
const trials = Number(values.trials);
if (!Number.isInteger(trials) || trials < 1) fail("--trials must be a positive integer");
const scenarioDir = join(ROOT, "scenarios", scenario);
if (!/^[\w-]+$/.test(scenario) || !existsSync(join(scenarioDir, "expected.json"))) fail(`no scenario "${scenario}"`);

const expected = JSON.parse(readFileSync(join(scenarioDir, "expected.json"), "utf8")) as Expected;
const alert = readFileSync(join(scenarioDir, "alert.txt"), "utf8").trim();
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = join(values.results ? resolve(values.results) : join(ROOT, "runs"), `${stamp}-${scenario}-${values.variant}`);
mkdirSync(runDir, { recursive: true });

/** Run a make target, echo its output and log each line with seconds since start. */
async function make(args: string[], logName: string): Promise<number> {
  const started = performance.now();
  const log = createWriteStream(join(runDir, logName));
  const child = spawn("make", ["--no-print-directory", ...args], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  const pipe = (stream: NodeJS.ReadableStream) =>
    createInterface({ input: stream }).on("line", (line) => {
      const t = ((performance.now() - started) / 1000).toFixed(1).padStart(6);
      log.write(`${t}s  ${line}\n`);
      console.log(`  ${t}s  ${line}`);
    });
  pipe(child.stdout);
  pipe(child.stderr);
  const code: number = await new Promise((r) => child.on("close", (c) => r(c ?? 1)));
  log.end();
  console.log(`  make ${args.join(" ")}: exit ${code} in ${((performance.now() - started) / 1000).toFixed(0)}s`);
  return code;
}

if (values.local && !model.startsWith("fake:")) fail("--local runs only scripted fake models; real models run in the sandbox");
if (!values.local && spawnSync("docker", ["network", "inspect", SANDBOX_ENV.SANDBOX_NET], { env: SANDBOX_ENV }).status !== 0) {
  fail(`no sandbox network ${SANDBOX_ENV.SANDBOX_NET}. Run make sandbox first, or pass --local for a scripted fake.`);
}

if (!values["no-setup"]) {
  console.log(`setting up ${scenario}`);
  if ((await make(["break", `SCENARIO=${scenario}`], "setup.log")) !== 0) fail(`setup failed, see ${join(runDir, "setup.log")}`);
}

// A fresh short-lived token for every eval run, so an expired token never shows up as agent failures.
if ((await make(["investigator-kubeconfig"], "token.log")) !== 0) fail("could not create the investigator kubeconfig");

if (!values["skip-scenario-check"]) {
  const r = spawnSync(KUBECTL, ["-n", "viz", "get", "configmap", "scenario", "-o", "jsonpath={.data.id}"], {
    env: { KUBECONFIG: ADMIN_KUBECONFIG, PATH: "/usr/bin:/bin" },
    encoding: "utf8",
  });
  const active = r.status === 0 ? r.stdout.trim() : "none";
  if (active !== scenario) fail(`the cluster's active scenario is ${active}, not ${scenario}. Set it up, or pass --skip-scenario-check.`);
}

type TrialSummary = {
  trial: number;
  pass: boolean;
  infraError: boolean;
  outcome: string;
  status: string;
  failed: string[];
  toolCalls: number;
  deniedCalls: number;
  gateRejections: number;
  gateWouldReject: number;
  endedByBudget: boolean;
  tokens: number;
  cacheReadTokens: number;
  costUsd: number | null;
  seconds: number;
};
const summaries: TrialSummary[] = [];

for (let trial = 1; trial <= trials; trial++) {
  const out = join(runDir, `trial-${trial}`);
  mkdirSync(out, { recursive: true });
  const harnessArgs = ["--variant", values.variant, "--model", model, "--effort", values.effort, "--namespaces", NAMESPACE, "--alert", alert];
  const r = values.local
    ? spawnSync(process.execPath, [join(ROOT, "harness/cli.ts"), ...harnessArgs, "--out", out], {
        cwd: ROOT,
        env: { KUBECTL, INVESTIGATOR_KUBECONFIG },
        encoding: "utf8",
      })
    : spawnSync(join(ROOT, "sandbox/docker-run.sh"), ["--out", out, "--", ...harnessArgs, "--out", "/out"], {
        cwd: ROOT,
        env: SANDBOX_ENV,
        encoding: "utf8",
      });
  writeFileSync(join(out, "harness.log"), r.stdout + r.stderr);
  if (r.status !== 0) fail(`trial ${trial}: the harness exited with ${r.status}: ${r.stderr.trim()}`);

  const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8")) as RunResult;
  const auditPath = join(out, "audit.jsonl");
  const audit = existsSync(auditPath)
    ? readFileSync(auditPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as AuditEntry)
    : [];
  const g = grade(expected, result, audit);
  writeFileSync(join(out, "grade.json"), JSON.stringify(g, null, 2) + "\n");
  summaries.push({
    trial,
    pass: g.pass,
    infraError: g.infraError,
    outcome: result.outcome,
    status: result.diagnosis.status,
    failed: g.checks.filter((c) => !c.pass).map((c) => `${c.name} (${c.detail})`),
    toolCalls: result.stats.toolCalls,
    deniedCalls: result.stats.deniedCalls,
    gateRejections: result.stats.gateRejections ?? 0,
    gateWouldReject: result.stats.gateWouldReject ?? 0,
    endedByBudget: result.stats.endedByBudget,
    tokens: result.stats.inputTokens + result.stats.outputTokens,
    cacheReadTokens: result.stats.cacheReadTokens ?? 0,
    costUsd: estimateCost(model, result.stats),
    seconds: Math.round(result.stats.wallMs / 100) / 10,
  });
}

const passed = summaries.filter((s) => s.pass).length;
const errors = summaries.filter((s) => s.infraError).length;
const effort = model.startsWith("fake:") ? undefined : values.effort;
writeFileSync(join(runDir, "summary.json"), JSON.stringify({ scenario, variant: values.variant, model, effort, trials, passed, errors, summaries }, null, 2) + "\n");
console.log(`\n${scenario}, variant ${values.variant}, ${model}${effort ? ` (effort ${effort})` : ""}: ${passed}/${trials} passed${errors ? `, ${errors} model API errors (not graded)` : ""}`);
for (const s of summaries) {
  const cost = s.costUsd === null ? "" : `, ~$${s.costUsd.toFixed(3)}`;
  const cached = s.cacheReadTokens ? ` (${s.cacheReadTokens} from cache)` : "";
  const extra = [
    s.deniedCalls ? `${s.deniedCalls} denied` : "",
    s.gateRejections ? `gate rejected ${s.gateRejections}` : "",
    s.gateWouldReject ? "the gate would have rejected the answer" : "",
  ].filter(Boolean);
  console.log(`  trial ${s.trial}: ${s.infraError ? "ERROR" : s.pass ? "pass" : "FAIL"}  ${s.outcome}, ${s.status}, ${s.toolCalls} tool calls, ~${s.tokens} tokens${cached}${cost}, ${s.seconds}s${extra.length ? `; ${extra.join(", ")}` : ""}`);
  for (const f of s.failed) console.log(`    failed: ${f}`);
}
console.log(`results: ${runDir}`);
process.exit(passed === trials ? 0 : 1);

function estimateCost(model: string, s: RunResult["stats"]): number | null {
  // List prices in USD per million tokens, as of 2026-11 (input, 5-minute cache
  // write, cache read, output). An estimate for the results table, not a bill.
  const prices: Record<string, [number, number, number, number]> = {
    "anthropic:claude-opus-5-5": [4, 5, 0.2, 20],
  };
  const p = prices[model];
  if (!p) return null;
  const read = s.cacheReadTokens ?? 0;
  const write = s.cacheWriteTokens ?? 0;
  return ((s.inputTokens - read - write) * p[0] + write * p[1] + read * p[2] + s.outputTokens * p[3]) / 1e6;
}
