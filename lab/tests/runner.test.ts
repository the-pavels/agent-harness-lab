// The runner's fixed commands, its transcript reader and how it finds a finished run.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { breakArgv, FIELD_CAP, gatewayKeyState, investigateArgv, readEvents, readOutcome, runDir } from "../page/runner/lib.ts";

const KNOWN = ["01-service-selector", "05-injection"];
const DIR = "/tmp/investigations/2026-11-18T19-00-00-3";

test("an investigation request can only become one fixed make eval command", () => {
  assert.deepEqual(investigateArgv({ scenario: "05-injection", variant: "full", model: "opus", resultsDir: DIR }, KNOWN), [
    "make", "--no-print-directory", "eval", "SCENARIO=05-injection", "VARIANT=full", "MODEL=anthropic:claude-opus-5-5", `EVAL_FLAGS=--no-setup --results ${DIR}`,
  ]);
  assert.equal(investigateArgv({ scenario: "05-injection", variant: "bare", model: "haiku", resultsDir: DIR }, KNOWN)?.[5], "MODEL=anthropic:claude-haiku-5-5");
  assert.equal(investigateArgv({ scenario: "01-service-selector", variant: "bare", model: "scripted", resultsDir: DIR }, KNOWN)?.[5], "MODEL=fake:01-service-selector");
  const bad: [string, unknown, unknown, string][] = [
    ["99-unknown", "full", "opus", DIR],
    ["01-service-selector; rm -rf ~", "full", "opus", DIR],
    ["01-service-selector", "C", "opus", DIR],
    ["01-service-selector", "full ", "opus", DIR],
    ["01-service-selector", "full", "anthropic:claude-opus-5-5", DIR],
    ["01-service-selector", "full", "claude", DIR],
    ["01-service-selector", "full", "constructor", DIR],
    ["01-service-selector", "full", "__proto__", DIR],
    ["01-service-selector", "full", "fake:whatever", DIR],
    ["01-service-selector", "full", "opus", "/tmp/a b"],
    ["01-service-selector", "full", "opus", "relative/dir"],
    ["01-service-selector", "full", "opus", "/tmp/$(id)"],
  ];
  for (const [scenario, variant, model, resultsDir] of bad) {
    assert.equal(investigateArgv({ scenario, variant, model, resultsDir }, KNOWN), null, JSON.stringify([scenario, variant, model, resultsDir]));
  }
  assert.equal(breakArgv("01-service-selector", KNOWN)?.join(" "), "make --no-print-directory break SCENARIO=01-service-selector");
  assert.equal(breakArgv("--eval=x", ["--eval=x"]), null, "a folder name that isn't a safe id never reaches make");
});

test("events: only complete lines, from an index, without the system prompt, long strings capped", () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-test-"));
  const path = join(dir, "transcript.jsonl");
  const huge = "x".repeat(FIELD_CAP + 500);
  writeFileSync(
    path,
    [
      JSON.stringify({ type: "run_start", system: "secret-ish prompt", alert: "a" }),
      JSON.stringify({ type: "tool_call", call_id: "t1", content: huge, input: { command: "get pods" } }),
      '{"type":"model_reply","text":"half writ', // still being written
    ].join("\n"),
  );
  const all = readEvents(path, 0);
  assert.equal(all.total, 2);
  assert.deepEqual(all.events[0], { type: "run_start", alert: "a" });
  const content = all.events[1]!.content as string;
  assert.ok(content.length < FIELD_CAP + 100 && content.endsWith("[… 500 more characters not shown on the page]"));
  assert.deepEqual(readEvents(path, 1).events.map((e) => e.type), ["tool_call"]);
  assert.deepEqual(readEvents(path, 5), { events: [], total: 2 });
  assert.deepEqual(readEvents(join(dir, "missing.jsonl"), 0), { events: [], total: 0 });
});

test("the gateway's key state comes from its latest start line", () => {
  assert.equal(gatewayKeyState("x egress: model gateway on :8080, API key loaded\n"), "loaded");
  assert.equal(gatewayKeyState("… API key loaded\n… no API key (model calls are refused)\n"), "missing");
  assert.equal(gatewayKeyState("… no API key (model calls are refused)\n… API key loaded\n"), "loaded");
  assert.equal(gatewayKeyState(""), "unknown");
});

test("the outcome is read from the run folder lab/evals/run.ts writes, once result.json exists", () => {
  const results = mkdtempSync(join(tmpdir(), "runner-test-"));
  assert.equal(runDir(join(results, "missing")), null);
  assert.equal(runDir(results), null);
  const run = join(results, "2026-11-19T08-00-00-04-red-herring-full");
  mkdirSync(run);
  writeFileSync(join(results, "stray.txt"), "");
  assert.equal(runDir(results), run);
  assert.equal(readOutcome(results), null, "no result.json yet: still running");
  writeFileSync(join(run, "result.json"), JSON.stringify({ outcome: "submitted" }));
  writeFileSync(join(run, "grade.json"), JSON.stringify({ pass: true }));
  writeFileSync(join(run, "summary.json"), JSON.stringify({ pass: true, costUsd: 0.42 }));
  assert.deepEqual(readOutcome(results), { result: { outcome: "submitted" }, grade: { pass: true }, costUsd: 0.42 });
});
