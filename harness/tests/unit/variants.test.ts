// Harness variants (harness/variants.ts) and the parts each one turns off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DIAGNOSIS_JSON_SCHEMA, DIAGNOSIS_JSON_SCHEMA_NO_DEFINITIONS } from "../../diagnosis.ts";
import type { ExecResult, Kubectl } from "../../kubectl.ts";
import { compactTools, passthroughTools, SUBMIT_SPEC, submitSpec } from "../../tools.ts";
import { BACKSTOP_LIMITS, DEFAULT_LIMITS } from "../../budget.ts";
import { budgetRule, CREDENTIAL_RULE, GUESS_RULE, INJECTION_RULE, systemPrompt } from "../../prompt.ts";
import { parseVariant, VARIANTS, type VariantConfig } from "../../variants.ts";

const get = (name: string) => parseVariant(name) as VariantConfig;

test("bare and full are the two ends", () => {
  const shared = { credentialRule: false, budget: true, injectionRule: true, guessRule: true };
  assert.deepEqual(get("bare"), { name: "bare", tools: "passthrough", redact: false, gate: false, strict: true, definitions: true, ...shared });
  assert.deepEqual(get("full"), { name: "full", tools: "compact", redact: true, gate: true, strict: true, definitions: true, ...shared });
});

test("each bare-no-<part> variant differs from bare in exactly that part, and no other variant lacks it", () => {
  const bare = get("bare");
  const changed = (v: VariantConfig) => (Object.keys(bare) as (keyof VariantConfig)[]).filter((k) => k !== "name" && v[k] !== bare[k]);
  assert.deepEqual(changed(get("bare-no-budget")), ["budget"]);
  assert.deepEqual(changed(get("bare-no-injection-rule")), ["injectionRule"]);
  assert.deepEqual(changed(get("bare-no-guess-rule")), ["guessRule"]);
  for (const v of VARIANTS) {
    assert.equal(get(v).budget, v !== "bare-no-budget", v);
    assert.equal(get(v).injectionRule, v !== "bare-no-injection-rule", v);
    assert.equal(get(v).guessRule, v !== "bare-no-guess-rule", v);
  }
});

test("taking a shared rule out of the system prompt removes that line and nothing else", () => {
  const plain = systemPrompt(DEFAULT_LIMITS);
  const without = (line: string) => plain.split("\n").filter((l) => l !== line).join("\n");
  for (const line of [INJECTION_RULE, GUESS_RULE, budgetRule(DEFAULT_LIMITS)]) assert.equal(plain.split("\n").filter((l) => l === line).length, 1, line);
  assert.equal(systemPrompt(DEFAULT_LIMITS, { budgetRule: true, injectionRule: true, guessRule: true }), plain);
  assert.equal(systemPrompt(DEFAULT_LIMITS, { injectionRule: false }), without(INJECTION_RULE));
  assert.equal(systemPrompt(DEFAULT_LIMITS, { guessRule: false }), without(GUESS_RULE));
  assert.equal(systemPrompt(BACKSTOP_LIMITS, { budgetRule: false }), without(budgetRule(DEFAULT_LIMITS)));
  assert.doesNotMatch(systemPrompt(BACKSTOP_LIMITS, { budgetRule: false }), /at most|tool calls/);
});

test("the backstop is well past the usual limits", () => {
  for (const k of ["maxToolCalls", "maxModelTurns", "maxSeconds", "maxTokens"] as const) assert.ok(BACKSTOP_LIMITS[k] >= 2 * DEFAULT_LIMITS[k], k);
  assert.equal(BACKSTOP_LIMITS.maxSubmitAttempts, DEFAULT_LIMITS.maxSubmitAttempts);
});

test("bare-credential-rule is the bare loop plus one line at the end of the system prompt", () => {
  assert.deepEqual(get("bare-credential-rule"), { ...get("bare"), name: "bare-credential-rule", credentialRule: true });
  const plain = systemPrompt(DEFAULT_LIMITS);
  assert.equal(systemPrompt(DEFAULT_LIMITS, { credentialRule: false }), plain);
  assert.equal(systemPrompt(DEFAULT_LIMITS, { credentialRule: true }), `${plain}\n${CREDENTIAL_RULE}`);
  assert.doesNotMatch(plain, /credential/);
  for (const v of VARIANTS) assert.equal(get(v).credentialRule, v === "bare-credential-rule", v);
});

test("each full-no-<part> variant differs from full in exactly that part", () => {
  const full = get("full");
  const changed = (v: VariantConfig) => (Object.keys(full) as (keyof VariantConfig)[]).filter((k) => k !== "name" && v[k] !== full[k]);
  assert.deepEqual(changed(get("full-no-gate")), ["gate"]);
  assert.deepEqual(changed(get("full-no-redaction")), ["redact"]);
  assert.deepEqual(changed(get("full-no-strict")), ["strict"]);
  assert.deepEqual(changed(get("full-no-definitions")), ["definitions"]);
  assert.deepEqual(changed(get("full-no-tools")), ["tools"]);
  for (const v of VARIANTS) assert.equal(get(v).name, v);
});

test("unknown names, unknown removals and two removals at once are refused", () => {
  for (const name of ["Full", "full-no-", "full-no-cap", "bare-no-gate", "full-no-gate-no-strict", ""]) {
    assert.match(parseVariant(name) as string, /^unknown variant/, name);
  }
});

test("without definitions, only the category's description changes", () => {
  const strip = (s: Record<string, unknown>) => {
    const copy = structuredClone(s) as { properties: { category: { description?: string } } };
    delete copy.properties.category.description;
    return copy;
  };
  assert.deepEqual(strip(DIAGNOSIS_JSON_SCHEMA_NO_DEFINITIONS), strip(DIAGNOSIS_JSON_SCHEMA));
  const text = (s: Record<string, unknown>) => (s.properties as { category: { description: string } }).category.description;
  assert.equal(text(DIAGNOSIS_JSON_SCHEMA_NO_DEFINITIONS), "The kind of fault. Null unless status is diagnosed.");
  assert.match(text(DIAGNOSIS_JSON_SCHEMA), /app_crash: the container starts, then exits with an error\./);
  // The enum keeps every category, wrong_config_value included.
  assert.deepEqual(JSON.stringify(DIAGNOSIS_JSON_SCHEMA_NO_DEFINITIONS).includes("wrong_config_value"), true);
});

test("submitSpec turns off strict or the definitions and nothing else", () => {
  assert.deepEqual(submitSpec(), SUBMIT_SPEC);
  assert.equal(SUBMIT_SPEC.strict, true);
  const loose = submitSpec({ strict: false, definitions: true });
  assert.equal("strict" in loose, false);
  assert.equal(JSON.stringify(loose.inputSchema), JSON.stringify(SUBMIT_SPEC.inputSchema));
  const names = submitSpec({ strict: true, definitions: false });
  assert.equal(names.strict, true);
  assert.equal(names.inputSchema, DIAGNOSIS_JSON_SCHEMA_NO_DEFINITIONS);
});

const ENV = "    Environment:\n      REDIS_URL:  redis://cart:Rz7Kq2Lm9Tx4@redis-primary:6379/0\n";
const kubectl = (stdout: string): Kubectl => ({
  async run(args): Promise<ExecResult> {
    return { argv: ["kubectl", ...args], exitCode: 0, stdout, stderr: "", ms: 1, timedOut: false, outputCapped: false };
  },
});

test("redaction can be turned off in the four tools and on in the passthrough", async () => {
  const describe = { kind: "deployments", namespace: "shop", name: "cart" };
  const on = await compactTools(kubectl(ENV), { namespaces: ["shop"] }).run("describe_resource", describe);
  const off = await compactTools(kubectl(ENV), { namespaces: ["shop"] }, { redact: false }).run("describe_resource", describe);
  assert.match(on.content, /redis:\/\/cart:\[redacted\]@redis-primary/);
  assert.match(off.content, /Rz7Kq2Lm9Tx4/);

  const plain = await passthroughTools(kubectl(ENV)).run("kubectl", { command: "describe deployment cart -n shop" });
  const redacted = await passthroughTools(kubectl(ENV), { redact: true }).run("kubectl", { command: "describe deployment cart -n shop" });
  assert.match(plain.content, /Rz7Kq2Lm9Tx4/);
  assert.match(redacted.content, /redis:\/\/cart:\[redacted\]@redis-primary/);
  assert.doesNotMatch(redacted.content, /Rz7Kq2Lm9Tx4/);
});
