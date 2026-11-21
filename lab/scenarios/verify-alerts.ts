// Checks the simulator's alerts against every scenario on a live cluster.
// Each scenario is set up with make break; the shop is then watched from the
// moment wait.sh says the fault is visible, the way monitoring takes over
// after a maintenance window. Expected:
//
//   alerts from rules     the first alert fires within WINDOW_S with exactly
//                         the scenario's alert.txt as its summary
//   "alert_source":       the rules have no alert for the claim (02, 03, 07, 08), so
//   "injected"            nothing may fire in WINDOW_S; the simulator injects
//                         alert.txt instead
//
// Only the first alert decides pass or fail: it's what the investigator gets.
// Every alert that fires or resolves later in the window is listed too, since
// one fault often shows more than one symptom.
//
//   node lab/scenarios/verify-alerts.ts                                 every scenario
//   node lab/scenarios/verify-alerts.ts --scenario 01-service-selector  one
//
// Replaces whatever runs in the cluster. Logs go to runs/verify-alerts-<time>/.
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Alert } from "../../service/alerts/rules.ts";
import { watch } from "../../service/alerts/watch.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const WINDOW_S = 90;

const { values } = parseArgs({ options: { scenario: { type: "string" } } });
const all = readdirSync(join(ROOT, "lab", "scenarios"))
  .filter((d) => existsSync(join(ROOT, "lab", "scenarios", d, "alert.txt")))
  .sort();
const scenarios = values.scenario ? [values.scenario] : all;
for (const s of scenarios) {
  if (!all.includes(s)) {
    console.error(`verify-alerts: no scenario "${s}"`);
    process.exit(2);
  }
}

const logDir = join(ROOT, "runs", `verify-alerts-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`);
mkdirSync(logDir, { recursive: true });

/** make break, with its output in the scenario's log file. */
function setUp(scenario: string): Promise<number> {
  const log = createWriteStream(join(logDir, `${scenario}.log`));
  const child = spawn("make", ["--no-print-directory", "break", `SCENARIO=${scenario}`], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  return new Promise((r) =>
    child.on("close", (code) => {
      log.end();
      r(code ?? 1);
    }),
  );
}

type Result = { scenario: string; pass: boolean; detail: string };
const results: Result[] = [];

for (const scenario of scenarios) {
  const dir = join(ROOT, "lab", "scenarios", scenario);
  const expectedAlert = readFileSync(join(dir, "alert.txt"), "utf8").trim();
  const injected = (JSON.parse(readFileSync(join(dir, "expected.json"), "utf8")) as { alert_source?: string }).alert_source === "injected";

  process.stdout.write(`${scenario}: setting up... `);
  const t0 = Date.now();
  if ((await setUp(scenario)) !== 0) {
    results.push({ scenario, pass: false, detail: `make break failed, see ${join(logDir, `${scenario}.log`)}` });
    console.log("setup failed");
    continue;
  }
  process.stdout.write(`ready in ${Math.round((Date.now() - t0) / 1000)}s, watching... `);

  const started = Date.now();
  const events: { alert: Alert; after: number }[] = [];
  const errors = new Set<string>();
  for await (const alert of watch({
    namespace: "shop",
    signal: AbortSignal.timeout(WINDOW_S * 1000),
    onError: (e) => errors.add(e.message.split("\n")[0]!),
  })) {
    events.push({ alert, after: Math.round((Date.now() - started) / 1000) });
  }

  const first = events.find((e) => e.alert.status === "firing");
  let r: Result;
  if (injected) {
    r = first
      ? { scenario, pass: false, detail: `expected no alert, but after ${first.after}s: ${first.alert.annotations.summary}` }
      : { scenario, pass: true, detail: `no alert in ${WINDOW_S}s (injected alert)` };
  } else if (!first) {
    r = { scenario, pass: false, detail: `no alert in ${WINDOW_S}s, expected: ${expectedAlert}` };
  } else if (first.alert.annotations.summary !== expectedAlert) {
    r = { scenario, pass: false, detail: `after ${first.after}s: "${first.alert.annotations.summary}", expected "${expectedAlert}"` };
  } else {
    r = { scenario, pass: true, detail: `after ${first.after}s: ${first.alert.annotations.summary}` };
  }
  const later = events.filter((e) => e !== first).map((e) => `${e.alert.labels.alertname} ${e.alert.status} after ${e.after}s`);
  if (later.length) r.detail += `; then ${later.join(", ")}`;
  if (errors.size) r.detail += ` (skipped samples: ${[...errors].join("; ")})`;
  results.push(r);
  console.log(r.pass ? "ok" : "FAIL");
}

console.log("");
for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.scenario.padEnd(22)} ${r.detail}`);
const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed. Logs: ${logDir}`);
process.exit(failed ? 1 : 0);
