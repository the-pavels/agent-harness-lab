// The whole suite: every scenario, each harness, k runs each, then the table.
//
//   node lab/evals/suite.ts --model anthropic:claude-opus-5-5 --trials 3
//   node lab/evals/suite.ts --model fake --trials 1        the hand solutions, free
//
//   node lab/evals/suite.ts --model anthropic:claude-haiku-5-5 --trials 10 \
//     --variants bare,full,full-no-gate,full-no-redaction,full-no-strict,full-no-definitions,full-no-tools
//
// Each scenario is set up once and every run reuses it: the investigator can't
// change the cluster, so all runs of a scenario see the same fault. The
// variants (harness/variants.ts) take turns, so drift in the cluster hits all
// of them alike. Results go to runs/suite-<time>/, one folder per run, and the
// table to report.md there.
// Ends with the healthy shop restored.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseVariant } from "../../harness/variants.ts";
import { readRuns, report } from "./report.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const { values } = parseArgs({
  options: {
    model: { type: "string" },
    trials: { type: "string", default: "3" },
    variants: { type: "string", default: "bare,full" },
    scenarios: { type: "string" },
    effort: { type: "string", default: "medium" },
  },
});

function fail(message: string): never {
  console.error(`suite: ${message}`);
  process.exit(2);
}

const model = values.model ?? fail("--model is required: anthropic:claude-opus-5-5, or fake for the hand solutions");
const trials = Number(values.trials);
if (!Number.isInteger(trials) || trials < 1) fail("--trials must be a whole number, 1 or more");
const variants = values.variants.split(",").map((v) => v.trim()).filter(Boolean);
for (const v of variants) {
  const parsed = parseVariant(v);
  if (typeof parsed === "string") fail(parsed);
}
const all = readdirSync(join(ROOT, "lab", "scenarios")).filter((d) => existsSync(join(ROOT, "lab", "scenarios", d, "expected.json"))).sort();
const scenarios = values.scenarios ? values.scenarios.split(",").map((s) => s.trim()) : all;
for (const s of scenarios) if (!all.includes(s)) fail(`no scenario "${s}"`);

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const out = join(ROOT, "runs", `suite-${stamp}`);
mkdirSync(out, { recursive: true });
console.log(`suite: ${scenarios.length} scenarios x ${variants.join(", ")} x ${trials}, ${model}, results in ${out}`);

const make = (...args: string[]) => spawnSync("make", ["--no-print-directory", ...args], { cwd: ROOT, stdio: "inherit" }).status ?? 1;

let setupFailures = 0;
for (const scenario of scenarios) {
  console.log(`\nsuite: setting up ${scenario}`);
  if (make("break", `SCENARIO=${scenario}`) !== 0) {
    console.error(`suite: setup of ${scenario} failed, skipping it`);
    setupFailures++;
    continue;
  }
  for (let t = 1; t <= trials; t++) {
    for (const variant of variants) {
      console.log(`\nsuite: ${scenario}, ${variant}, run ${t} of ${trials}`);
      const m = model === "fake" ? `fake:${scenario}` : model;
      // A failed run exits 1 and is in the table; only a missing summary means the run itself broke.
      spawnSync("node", ["lab/evals/run.ts", "--scenario", scenario, "--variant", variant, "--model", m, "--effort", values.effort, "--no-setup", "--results", out], {
        cwd: ROOT,
        stdio: "inherit",
      });
    }
  }
}

console.log("\nsuite: restoring the healthy shop");
make("reset-shop", "app");

const runs = readRuns(out);
const expected = scenarios.length * variants.length * trials;
const table = report(runs) + (runs.length < expected ? `\n${expected - runs.length} of ${expected} runs left no summary (setup or harness failure); see the run folders and the output above.\n` : "");
writeFileSync(join(out, "report.md"), table);
console.log(`\n${table}\nsuite: table in ${join(out, "report.md")}`);
process.exit(setupFailures || runs.length < expected ? 1 : 0);
