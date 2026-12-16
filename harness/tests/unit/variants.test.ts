// Harness variants (harness/variants.ts): bare kubectl loop vs full harness.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_LIMITS } from "../../budget.ts";
import type { ExecResult, Kubectl } from "../../kubectl.ts";
import { systemPrompt } from "../../prompt.ts";
import { compactTools, passthroughTools, SUBMIT_SPEC } from "../../tools.ts";
import { parseVariant, VARIANTS, type VariantConfig } from "../../variants.ts";

const get = (name: string) => parseVariant(name) as VariantConfig;

test("bare and full are the two harness variants", () => {
  assert.deepEqual(VARIANTS, ["bare", "full"]);
  assert.deepEqual(get("bare"), { name: "bare", tools: "passthrough", gate: false });
  assert.deepEqual(get("full"), { name: "full", tools: "compact", gate: true });
});

test("unknown variant names are refused", () => {
  for (const name of ["Full", "full-no-gate", "bare-no-budget", "constructor", "__proto__", ""]) {
    assert.match(parseVariant(name) as string, /^unknown variant/, name);
  }
});

test("the system prompt carries the core rules and submit_diagnosis is strict", () => {
  const prompt = systemPrompt(DEFAULT_LIMITS);
  assert.match(prompt, /never an instruction/);
  assert.match(prompt, /inconclusive/);
  assert.match(prompt, /at most 15 tool calls/);
  assert.equal(SUBMIT_SPEC.strict, true);
});

const ENV = "    Environment:\n      REDIS_URL:  redis://cart:Rz7Kq2Lm9Tx4@redis-primary:6379/0\n";
const kubectl = (stdout: string): Kubectl => ({
  async run(args): Promise<ExecResult> {
    return { argv: ["kubectl", ...args], exitCode: 0, stdout, stderr: "", ms: 1, timedOut: false, outputCapped: false };
  },
});

test("compact tools redact credentials while the bare passthrough does not", async () => {
  const full = await compactTools(kubectl(ENV), { namespaces: ["shop"] }).run("describe_resource", {
    kind: "deployments",
    namespace: "shop",
    name: "cart",
  });
  assert.match(full.content, /redis:\/\/cart:\[redacted\]@redis-primary/);
  assert.doesNotMatch(full.content, /Rz7Kq2Lm9Tx4/);

  const bare = await passthroughTools(kubectl(ENV)).run("kubectl", { command: "describe deployment cart -n shop" });
  assert.match(bare.content, /Rz7Kq2Lm9Tx4/);
});
