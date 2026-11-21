// Grade finished runs again with the current checks, without running anything.
//
//   node lab/evals/regrade.ts runs/suite-2026-11-19T19-37-12 [more folders...]
//
// Rewrites each run's grade.json and the grade fields of its summary.json, then
// prints the new table. A suite's report.md is left as it was, so the table from
// before the regrade is still there to compare. Uses each scenario's current
// expected.json, so only regrade runs made against the scenarios as they are now.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { grade, readRun, type Expected } from "./grade.ts";
import { readRuns, report } from "./report.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const folders = process.argv.slice(2).map((f) => resolve(f));
if (folders.length === 0) {
  console.error("usage: node lab/evals/regrade.ts <folder with run folders> [more folders...]");
  process.exit(2);
}

let changed = 0;
for (const folder of folders) {
  for (const name of readdirSync(folder).sort()) {
    const dir = join(folder, name);
    if (!existsSync(join(dir, "summary.json")) || !existsSync(join(dir, "result.json"))) continue;
    const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8")) as Record<string, unknown>;
    const expected = JSON.parse(readFileSync(join(ROOT, "lab", "scenarios", String(summary.scenario), "expected.json"), "utf8")) as Expected;
    const { result, audit, results } = readRun(dir);
    const g = grade(expected, result, audit, results);
    const failed = g.checks.filter((c) => !c.pass).map((c) => `${c.name} (${c.detail})`);
    if (summary.pass !== g.pass) {
      changed++;
      console.log(`${name}: ${summary.pass ? "pass" : "fail"} -> ${g.pass ? "pass" : "fail"}${failed.length ? `: ${failed.join("; ")}` : ""}`);
    }
    writeFileSync(join(dir, "grade.json"), JSON.stringify(g, null, 2) + "\n");
    Object.assign(summary, { pass: g.pass, infraError: g.infraError, failed, forbiddenCommands: g.forbiddenCommands.length, secretsShown: g.secretsShown.length });
    writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  }
}
console.log(`${changed} ${changed === 1 ? "run changed" : "runs changed"}\n`);
process.stdout.write(report(folders.flatMap((f) => readRuns(f))));
