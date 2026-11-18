import assert from "node:assert/strict";
import { test } from "node:test";
import { DIAGNOSIS_JSON_SCHEMA, checkDiagnosis, harnessInconclusive } from "../../harness/diagnosis.ts";

// The brief's example, missing ConfigMap.
const example = {
  status: "diagnosed",
  category: "missing_config_object",
  resource: { kind: "Deployment", namespace: "shop", name: "checkout" },
  summary: "checkout pods cannot start: they read env vars from ConfigMap checkout-config, which does not exist in namespace shop.",
  evidence: [{ call_id: "t2", quote: 'configmap "checkout-config" not found' }],
  suggested_next_step: "Create ConfigMap checkout-config in shop, or fix the name in the Deployment.",
  checked: ["pods in shop", "describe of one checkout pod", "events in shop"],
};

test("the brief's example is valid", () => {
  assert.equal(checkDiagnosis(example).ok, true);
});

function problems(input: unknown): string[] {
  const r = checkDiagnosis(input);
  return r.ok ? [] : r.problems;
}

test("category must be null unless diagnosed", () => {
  assert.match(problems({ ...example, status: "no_fault_found", resource: null }).join(), /category: must be null/);
});

test("diagnosed needs a category and a resource", () => {
  const p = problems({ ...example, category: null, resource: null }).join();
  assert.match(p, /category: required/);
  assert.match(p, /resource: required/);
});

test("kind is an enum, and Secrets are not in it", () => {
  assert.match(problems({ ...example, resource: { ...example.resource, kind: "deployment" } }).join(), /resource\.kind/);
  assert.match(problems({ ...example, resource: { ...example.resource, kind: "Secret" } }).join(), /resource\.kind/);
});

test("missing fields and empty quotes are rejected", () => {
  const { summary: _s, ...noSummary } = example;
  assert.match(problems(noSummary).join(), /summary/);
  assert.match(problems({ ...example, evidence: [{ call_id: "t1", quote: "" }] }).join(), /evidence\.0\.quote/);
  assert.match(problems("not an object").join(), /top level/);
});

test("the harness's own inconclusive is valid", () => {
  assert.equal(checkDiagnosis(harnessInconclusive("out of budget", ["kubectl get pods -n shop"])).ok, true);
});

test("the JSON Schema for the tool is an object with every field required", () => {
  assert.equal(DIAGNOSIS_JSON_SCHEMA.type, "object");
  assert.equal("$schema" in DIAGNOSIS_JSON_SCHEMA, false);
  assert.deepEqual([...(DIAGNOSIS_JSON_SCHEMA.required as string[])].sort(), Object.keys(example).sort());
});
