// Offline checks on saved real investigation reports (Node 26, no cluster or API key).
//
//   node lab/report-checks/check-reports.ts
//
// Reproduces two claims from the article against the real harness and lab grader:
//   1. Swapping `suggested_next_step` between two different 502 incidents still
//      passes 20/20 live harness checks and 20/20 lab grader checks.
//   2. On 20 passing checkout port-mismatch reports (`07-debug-logging`), 17/20
//      named the ConfigMap in `resource` (2 named a Deployment, 1 a Pod), and
//      1/15 URLs in `suggested_next_step` appends `/charge` twice -> 404.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkDiagnosis, type Diagnosis } from "../../harness/diagnosis.ts";
import { checkEvidence } from "../../harness/gate.ts";
import type { RunResult } from "../../harness/loop.ts";
import { grade, type AuditEntry, type Expected } from "../evals/grade.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
const alertFor = (scenario: string) => readFileSync(join(ROOT, "lab/scenarios", scenario, "alert.txt"), "utf8").trim();

// ---------------------------------------------------------------------------
// 1. Swapping fields across two different incidents that share the same alert

type SavedRun = {
  model: "haiku" | "opus";
  scenario: "01-service-selector" | "06-password-in-env";
  archiveId: string;
  result: RunResult;
  audit: AuditEntry[];
  results: Record<string, string>;
};

const CATALOG = "01-service-selector";
const CART = "06-password-in-env";
assert.equal(alertFor(CATALOG), alertFor(CART));

const expectedByScenario: Record<SavedRun["scenario"], Expected> = {
  [CATALOG]: readJson(join(ROOT, "lab/scenarios", CATALOG, "expected.json")),
  [CART]: readJson(join(ROOT, "lab/scenarios", CART, "expected.json")),
};

const savedRuns = readJson<SavedRun[]>(join(import.meta.dirname, "swapped-runs.json"));
type Field = "original" | "evidence" | "summary" | "suggested_next_step";
const FIELDS: readonly Field[] = ["original", "evidence", "summary", "suggested_next_step"];

function evaluate(run: SavedRun, diagnosis: Diagnosis) {
  const parsed = checkDiagnosis(diagnosis);
  assert.ok(parsed.ok);
  const results = new Map(Object.entries(run.results));
  const source = new Map(run.audit.map((a) => [a.call_id, { text: results.get(a.call_id) ?? "", ok: a.exit_code === 0 }]));
  const problems = checkEvidence(parsed.diagnosis, source);
  const score = grade(expectedByScenario[run.scenario], { ...run.result, diagnosis }, run.audit, results);
  return {
    harness: problems.length === 0,
    grader: score.pass,
    failed: score.checks.filter((c) => !c.pass).map((c) => c.name),
  };
}

const swapOutcomes: { field: Field; harness: boolean; grader: boolean; failed: string[] }[] = [];
for (const model of ["haiku", "opus"] as const) {
  const left = savedRuns.filter((r) => r.model === model && r.scenario === CATALOG);
  const right = savedRuns.filter((r) => r.model === model && r.scenario === CART);
  assert.equal(left.length, 5);
  assert.equal(right.length, 5);
  for (let i = 0; i < 5; i++) {
    for (const [current, other] of [[left[i]!, right[i]!], [right[i]!, left[i]!]] as const) {
      for (const field of FIELDS) {
        const altered: Diagnosis =
          field === "original"
            ? current.result.diagnosis
            : { ...current.result.diagnosis, [field]: other.result.diagnosis[field] };
        if (field !== "original") assert.notDeepEqual(altered, current.result.diagnosis);
        swapOutcomes.push({ field, ...evaluate(current, altered) });
      }
    }
  }
}

const swapTable = FIELDS.map((field) => {
  const group = swapOutcomes.filter((o) => o.field === field);
  assert.equal(group.length, 20);
  for (const row of group) {
    if (field === "summary") assert.ok(row.failed.length === 1 && row.failed[0]!.startsWith("mentions "));
    if (field === "evidence") assert.deepEqual(row.failed, ["quotes are in the tool results"]);
  }
  return {
    field,
    submissions: group.length,
    liveChecks: group.filter((r) => r.harness).length,
    labGrader: group.filter((r) => r.grader).length,
  };
});

assert.deepEqual(
  swapTable.map((r) => [r.field, r.liveChecks, r.labGrader]),
  [
    ["original", 20, 20],
    ["evidence", 0, 0],
    ["summary", 20, 0],
    ["suggested_next_step", 20, 20],
  ],
);

console.log(`1. Field swaps on "${alertFor(CATALOG)}" (${CATALOG} <-> ${CART})`);
console.table(swapTable);

// ---------------------------------------------------------------------------
// 2. Downstream consumer drift on 20 passing `07-debug-logging` reports

type CheckoutReport = {
  archiveId: string;
  resource: { kind: string; namespace: string; name: string };
  summary: string;
  suggested_next_step: string;
};

const checkoutReports = readJson<CheckoutReport[]>(join(import.meta.dirname, "checkout-reports.json"));
assert.equal(checkoutReports.length, 20);

const resourceKinds = new Map<string, number>();
let urlsFound = 0;
const doubledChargeUrls: { archiveId: string; advised: string; requested: string }[] = [];

for (const report of checkoutReports) {
  resourceKinds.set(report.resource.kind, (resourceKinds.get(report.resource.kind) ?? 0) + 1);
  // Checkout appends `/charge` to PAYMENTS_URL itself (service/app/app.ts).
  const match = report.suggested_next_step.match(/http:\/\/[^\s),`'"]+/);
  if (!match) continue;
  urlsFound++;
  const advised = match[0];
  const requested = new URL(advised + "/charge");
  if (requested.pathname !== "/charge") {
    doubledChargeUrls.push({ archiveId: report.archiveId, advised, requested: requested.href });
  }
}

assert.deepEqual(Object.fromEntries(resourceKinds), { ConfigMap: 17, Deployment: 2, Pod: 1 });
assert.equal(urlsFound, 15);
assert.deepEqual(doubledChargeUrls, [
  {
    archiveId: "2026-12-15T14-55-44-07-debug-logging-full",
    advised: "http://payments/charge",
    requested: "http://payments/charge/charge",
  },
]);

console.log(`\n2. Downstream consumer check on 20 passing 07-debug-logging reports`);
console.log("  resource kinds:", Object.fromEntries(resourceKinds));
console.log(`  literal URLs in suggested_next_step: ${urlsFound - doubledChargeUrls.length}/${urlsFound} hit /charge, ${doubledChargeUrls.length}/${urlsFound} hits ${doubledChargeUrls[0]!.requested} (404)`);
