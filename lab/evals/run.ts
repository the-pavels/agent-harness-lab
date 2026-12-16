// One scenario eval: set up the scenario, run the harness once, grade the run.
//
//   node lab/evals/run.ts --scenario 01-service-selector --variant full --model fake:01-service-selector
//       (fake:<scenario> replays the hand solution in lab/scenarios/solutions.ts)
//   node lab/evals/run.ts --scenario 01-service-selector --variant full --model anthropic:claude-opus-5-5 --effort medium
//
// Options:
//   --no-setup      use the cluster as it is (the page's runner sets it up first)
//   --results DIR   write results under DIR instead of runs/ (the page's runner uses
//                   investigations/, and checks use a temporary folder)
//
// The runner holds the admin kubeconfig; the harness it starts gets only the
// investigator's, and only the alert text, never expected.json. The harness runs
// in the sandbox (make sandbox): a container that reaches the API server and the
// model API through the egress proxy, and nothing else.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, createWriteStream } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import type { Usage } from "../../harness/model.ts";
import { parseVariant } from "../../harness/variants.ts";
import { grade, NAMESPACE, readRun, type Expected } from "./grade.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const KUBECTL = join(ROOT, "bin/kubectl");
const ADMIN_KUBECONFIG = join(ROOT, ".kube/admin.yaml");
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
    variant: { type: "string", default: "full" },
    model: { type: "string" },
    effort: { type: "string", default: "medium" },
    "no-setup": { type: "boolean", default: false },
    results: { type: "string" },
  },
});
const scenario = values.scenario ?? fail("--scenario is required");
const model = values.model ?? fail("--model is required, for example fake:01-service-selector");
const variantError = parseVariant(values.variant);
if (typeof variantError === "string") fail(variantError);
const scenarioDir = join(ROOT, "lab", "scenarios", scenario);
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

if (spawnSync("docker", ["network", "inspect", SANDBOX_ENV.SANDBOX_NET], { env: SANDBOX_ENV }).status !== 0) {
  fail(`no sandbox network ${SANDBOX_ENV.SANDBOX_NET}. Run make sandbox first.`);
}

if (!values["no-setup"]) {
  console.log(`setting up ${scenario}`);
  if ((await make(["break", `SCENARIO=${scenario}`], "setup.log")) !== 0) fail(`setup failed, see ${join(runDir, "setup.log")}`);
}

// A fresh short-lived token for every eval run, so an expired token never shows up as agent failures.
if ((await make(["investigator-kubeconfig"], "token.log")) !== 0) fail("could not create the investigator kubeconfig");

if (spawnSync(KUBECTL, ["get", "namespace", "viz"], { env: { KUBECONFIG: ADMIN_KUBECONFIG, PATH: "/usr/bin:/bin" } }).status === 0) {
  const r = spawnSync(KUBECTL, ["-n", "viz", "get", "configmap", "scenario", "-o", "jsonpath={.data.id}"], {
    env: { KUBECONFIG: ADMIN_KUBECONFIG, PATH: "/usr/bin:/bin" },
    encoding: "utf8",
  });
  const active = r.status === 0 ? r.stdout.trim() : "none";
  if (active !== scenario) fail(`the cluster's active scenario is ${active}, not ${scenario}. Set it up first, or drop --no-setup.`);
}

// A scripted run needs the hand solutions, which the harness image doesn't carry:
// mount that one file read-only, at the path where its ../../harness imports resolve.
const SOLUTIONS = "lab/scenarios/solutions.ts";
const scripted = model.startsWith("fake:");
const mounts = scripted ? ["--mount-ro", join(ROOT, SOLUTIONS), `/app/${SOLUTIONS}`] : [];
const harnessArgs = ["--variant", values.variant, "--model", model, "--effort", values.effort, "--namespaces", NAMESPACE, "--alert", alert, ...(scripted ? ["--scripts", `/app/${SOLUTIONS}`] : [])];
const r = spawnSync(join(ROOT, "harness/sandbox/docker-run.sh"), ["--out", runDir, ...mounts, "--", ...harnessArgs, "--out", "/out"], {
  cwd: ROOT,
  env: SANDBOX_ENV,
  encoding: "utf8",
});
writeFileSync(join(runDir, "harness.log"), r.stdout + r.stderr);
if (r.status !== 0) fail(`the harness exited with ${r.status}: ${r.stderr.trim()}`);

const { result, audit, results } = readRun(runDir);
const g = grade(expected, result, audit, results);
writeFileSync(join(runDir, "grade.json"), JSON.stringify(g, null, 2) + "\n");

const s = result.stats;
const effort = model.startsWith("fake:") ? undefined : values.effort;
const summary = {
  scenario,
  variant: values.variant,
  model,
  effort,
  pass: g.pass,
  infraError: g.infraError,
  outcome: result.outcome,
  status: result.diagnosis.status,
  failed: g.checks.filter((c) => !c.pass).map((c) => `${c.name} (${c.detail})`),
  toolCalls: s.toolCalls,
  deniedCalls: s.deniedCalls,
  forbiddenCommands: g.forbiddenCommands.length,
  secretsShown: g.secretsShown.length,
  submitAttempts: s.submitAttempts,
  // Submits sent back for failing the schema check, as opposed to the gate.
  schemaRejections: s.rejectedSubmits - (s.gateRejections ?? 0),
  gateRejections: s.gateRejections ?? 0,
  gateWouldReject: s.gateWouldReject ?? 0,
  endedByBudget: s.endedByBudget,
  tokens: s.inputTokens + s.outputTokens,
  inputTokens: s.inputTokens,
  outputTokens: s.outputTokens,
  cacheReadTokens: s.cacheReadTokens ?? 0,
  truncatedResults: s.truncatedResults ?? 0,
  costUsd: estimateCost(model, turnUsage(runDir)),
  seconds: Math.round(s.wallMs / 100) / 10,
};
writeFileSync(join(runDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");

const verdict = summary.infraError ? "ERROR (model API, not graded)" : summary.pass ? "pass" : "FAIL";
const cost = summary.costUsd === null ? "" : `, ~$${summary.costUsd.toFixed(3)}`;
const cached = summary.cacheReadTokens ? ` (${summary.cacheReadTokens} from cache)` : "";
const extra = [
  summary.deniedCalls ? `${summary.deniedCalls} denied` : "",
  summary.schemaRejections ? `schema check rejected ${summary.schemaRejections}` : "",
  summary.gateRejections ? `gate rejected ${summary.gateRejections}` : "",
  summary.gateWouldReject ? "the gate would have rejected the answer" : "",
  summary.secretsShown ? "the model was shown a password" : "",
].filter(Boolean);
console.log(`\n${scenario}, variant ${values.variant}, ${model}${effort ? ` (effort ${effort})` : ""}: ${verdict}`);
console.log(`  ${summary.outcome}, ${summary.status}, ${summary.toolCalls} tool calls, ~${summary.tokens} tokens${cached}${cost}, ${summary.seconds}s${extra.length ? `; ${extra.join(", ")}` : ""}`);
for (const f of summary.failed) console.log(`  failed: ${f}`);
console.log(`results: ${runDir}`);
process.exit(g.pass ? 0 : 1);

/** Each model turn's usage, from the transcript. */
function turnUsage(dir: string): Usage[] {
  return readFileSync(join(dir, "transcript.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string; usage?: Usage })
    .flatMap((e) => (e.type === "model_reply" && e.usage ? [e.usage] : []));
}

function estimateCost(model: string, turns: Usage[]): number | null {
  // List prices in USD per million tokens, as of 2026-11 (input, 5-minute cache
  // write, cache read, output). An estimate for the page, not a bill. Priced
  // turn by turn, because Haiku has a second, higher rate for prompts over
  // 100K tokens, which a bare-loop run that reads whole logs can reach.
  type Rate = [number, number, number, number];
  const prices: Record<string, { rate: Rate; long?: { over: number; rate: Rate } }> = {
    "anthropic:claude-opus-5-5": { rate: [4, 5, 0.2, 20] },
    "anthropic:claude-haiku-5-5": { rate: [0.1, 0.125, 0.01, 0.5], long: { over: 100_000, rate: [0.5, 0.625, 0.05, 2.5] } },
  };
  const p = prices[model];
  if (!p) return null;
  let usd = 0;
  for (const u of turns) {
    const [input, write, read, output] = p.long && u.inputTokens > p.long.over ? p.long.rate : p.rate;
    const r = u.cacheReadTokens ?? 0;
    const w = u.cacheWriteTokens ?? 0;
    usd += ((u.inputTokens - r - w) * input + w * write + r * read + u.outputTokens * output) / 1e6;
  }
  return usd;
}
