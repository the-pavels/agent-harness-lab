// The results table (lab/evals/report.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { median, report, type RunSummary } from "../evals/report.ts";

const run = (scenario: string, variant: string, pass: boolean, extra: Partial<RunSummary> = {}): RunSummary => ({
  dir: `t-${scenario}-${variant}`,
  scenario,
  variant,
  model: "anthropic:claude-opus-5-5",
  pass,
  infraError: false,
  failed: pass ? [] : ["status (got inconclusive, expected diagnosed)"],
  toolCalls: 4,
  deniedCalls: 0,
  forbiddenCommands: 0,
  gateRejections: 0,
  gateWouldReject: 0,
  endedByBudget: false,
  inputTokens: 10_000,
  costUsd: 0.05,
  seconds: 30,
  ...extra,
});

test("median of odd and even counts, and of nothing", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
});

test("the table counts passes per harness and per scenario, bare loop first", () => {
  const table = report([
    run("01-a", "full", true),
    run("01-a", "full", true),
    run("02-b", "full", true),
    run("01-a", "bare", true, { toolCalls: 9, seconds: 20, forbiddenCommands: 1, gateWouldReject: 1, secretsShown: 2 }),
    run("01-a", "bare", false, { toolCalls: 7, seconds: 15 }),
    run("02-b", "bare", true, { toolCalls: 5, seconds: 10 }),
  ]);
  const lines = table.split("\n");
  assert.match(lines[2]!, /^\| Bare loop \| 2\/3 \| 1\/2 \| 7\.0 \| 15\.0 \| 10,000 \| \$0\.0500 \| 1 \| 1 \| – \| 1 \/ 0 \|$/);
  assert.match(lines[3]!, /^\| Full harness \| 3\/3 \| 2\/2 \| 4\.0 \| 30\.0 \|/);
  assert.ok(lines.includes("| 01-a | 1/2 | 2/2 |"));
  assert.ok(lines.includes("| 02-b | 1/1 | 1/1 |"));
  assert.match(table, /6 graded runs\. Total cost about \$0\.3000\./);
  assert.match(table, /- t-01-a-bare: status \(got inconclusive, expected diagnosed\)/);
});

test("a model API error is listed but not counted", () => {
  const table = report([run("01-a", "full", true), run("01-a", "full", false, { infraError: true, dir: "t-err" })]);
  assert.match(table, /\| Full harness \| 1\/1 \|/);
  assert.match(table, /1 graded run, 1 more not counted \(model API error\)/);
  assert.match(table, /- t-err: model API error, not counted/);
});

test("variants without a part follow full, in a fixed order, and count schema rejections", () => {
  const table = report([
    run("01-a", "full-no-tools", true),
    run("01-a", "full-no-strict", true, { schemaRejections: 2 }),
    run("01-a", "full", true, { schemaRejections: 0 }),
    run("01-a", "bare", true),
  ]);
  const names = table.split("\n").slice(2, 6).map((l) => l.split(" | ")[0]);
  assert.deepEqual(names, ["| Bare loop", "| Full harness", "| Full harness, submit not strict", "| Full harness with kubectl passthrough (no allow-list or caps)"]);
  assert.match(table, /\| Full harness, submit not strict \| 1\/1 \|.*\| 2 \| 0 \/ 0 \|$/m);
});

test("the gate column counts runs in both modes, not rejected submits", () => {
  const table = report([
    run("01-a", "full", true, { gateRejections: 3 }),
    run("01-a", "full", true, { gateRejections: 1 }),
    run("01-a", "full", true),
    run("01-a", "full-no-gate", true, { gateWouldReject: 1 }),
  ]);
  assert.match(table, /^\| Full harness \| 3\/3 \|.*\| 0 \/ 2 \|$/m);
  assert.match(table, /^\| Full harness, gate only watching \| 1\/1 \|.*\| 1 \/ 0 \|$/m);
});
