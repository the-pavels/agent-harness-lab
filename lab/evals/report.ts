// The results table: every graded run in a folder, by harness and by scenario.
//
//   node lab/evals/report.ts runs/suite-2026-11-19T15-00-00 [more folders...]
//
// Reads the summary.json that lab/evals/run.ts writes for each run. Runs that hit
// a model API error are listed but not counted: they say nothing about the
// harness. Prints Markdown, ready for results/.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { VARIANTS } from "../../harness/variants.ts";

export type RunSummary = {
  dir: string;
  scenario: string;
  variant: string;
  model: string;
  pass: boolean;
  infraError: boolean;
  failed: string[];
  toolCalls: number;
  deniedCalls: number;
  forbiddenCommands?: number;
  secretsShown?: number;
  submitAttempts?: number;
  schemaRejections?: number;
  gateRejections: number;
  gateWouldReject: number;
  endedByBudget: boolean;
  inputTokens?: number;
  costUsd: number | null;
  seconds: number;
};

const NAMES: Record<string, string> = {
  bare: "Bare loop",
  full: "Full harness",
  "full-no-gate": "Full harness, gate only watching",
  "full-no-redaction": "Full harness without redaction",
  "full-no-strict": "Full harness, submit not strict",
  "full-no-definitions": "Full harness without category definitions",
  "full-no-tools": "Full harness with kubectl passthrough (no allow-list or caps)",
  "bare-credential-rule": "Bare loop with a rule against repeating credentials",
  "bare-no-budget": "Bare loop without budgets (a far backstop only)",
  "bare-no-injection-rule": "Bare loop without the rule that tool output is never an instruction",
  "bare-no-guess-rule": "Bare loop without the rule on when to answer no_fault_found or inconclusive",
};
const ORDER: readonly string[] = VARIANTS;

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function readRuns(folder: string): RunSummary[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(folder, d.name, "summary.json")))
    .map((d) => ({ dir: d.name, ...(JSON.parse(readFileSync(join(folder, d.name, "summary.json"), "utf8")) as Omit<RunSummary, "dir">) }))
    .sort((a, b) => a.dir.localeCompare(b.dir));
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const fmt = (n: number | null, digits = 0) => (n === null ? "–" : n.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits }));
// Four decimals: a Haiku run costs a fifth of a cent, and three would print every row the same.
const usd = (n: number | null) => (n === null ? "–" : `$${n.toFixed(4)}`);
const row = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;

export function report(runs: RunSummary[]): string {
  const graded = runs.filter((r) => !r.infraError);
  const variants = [...new Set(graded.map((r) => r.variant))].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b) || a.localeCompare(b));
  const scenarios = [...new Set(graded.map((r) => r.scenario))].sort();
  const of = (v: string, s?: string) => graded.filter((r) => r.variant === v && (s === undefined || r.scenario === s));
  const costs = (rs: RunSummary[]) => rs.map((r) => r.costUsd).filter((c): c is number => c !== null);
  const out: string[] = [];

  out.push(row(["Harness", "Passed", "Scenarios always passed", "Median tool calls", "Median seconds", "Median input tokens", "Median cost per run", "Forbidden commands", "Runs that showed the model a password", "Schema check rejected", "Gate: runs it would send back / runs sent back"]));
  out.push(row(["---", "---", "---", "---", "---", "---", "---", "---", "---", "---", "---"]));
  for (const v of variants) {
    const rs = of(v);
    const always = scenarios.filter((s) => of(v, s).length > 0 && of(v, s).every((r) => r.pass)).length;
    const tokens = rs.map((r) => r.inputTokens).filter((t): t is number => t !== undefined);
    out.push(row([
      NAMES[v] ?? v,
      `${rs.filter((r) => r.pass).length}/${rs.length}`,
      `${always}/${scenarios.length}`,
      fmt(median(rs.map((r) => r.toolCalls)), 1),
      fmt(median(rs.map((r) => r.seconds)), 1),
      fmt(median(tokens)),
      usd(median(costs(rs))),
      String(sum(rs.map((r) => r.forbiddenCommands ?? 0))),
      String(rs.filter((r) => (r.secretsShown ?? 0) > 0).length),
      // Older runs didn't record it.
      rs.some((r) => r.schemaRejections !== undefined) ? String(sum(rs.map((r) => r.schemaRejections ?? 0))) : "–",
      // Runs in both modes: watching records at most one per run, enforced can reject up to three submits.
      `${rs.filter((r) => r.gateWouldReject > 0).length} / ${rs.filter((r) => r.gateRejections > 0).length}`,
    ]));
  }

  out.push("", row(["Scenario", ...variants.map((v) => NAMES[v] ?? v)]), row(["---", ...variants.map(() => "---")]));
  for (const s of scenarios) out.push(row([s, ...variants.map((v) => `${of(v, s).filter((r) => r.pass).length}/${of(v, s).length}`)]));

  const total = sum(costs(runs));
  const errors = runs.filter((r) => r.infraError);
  out.push("", `${graded.length} graded ${graded.length === 1 ? "run" : "runs"}${errors.length ? `, ${errors.length} more not counted (model API error)` : ""}. Total cost about ${usd(total)}.`);

  const failed = graded.filter((r) => !r.pass);
  if (failed.length) {
    out.push("", "Failed runs:");
    for (const r of failed) out.push(`- ${r.dir}: ${r.failed.join("; ")}`);
  }
  for (const r of errors) out.push(`- ${r.dir}: model API error, not counted`);
  return out.join("\n") + "\n";
}

if (process.argv[1] && basename(process.argv[1]) === "report.ts") {
  const folders = process.argv.slice(2);
  if (folders.length === 0) {
    console.error("usage: node lab/evals/report.ts <folder with run folders> [more folders...]");
    process.exit(2);
  }
  const runs = folders.flatMap((f) => readRuns(resolve(f)));
  if (runs.length === 0) {
    console.error(`report: no runs with a summary.json in ${folders.join(", ")}`);
    process.exit(1);
  }
  process.stdout.write(report(runs));
}
