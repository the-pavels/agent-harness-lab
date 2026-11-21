// One investigation: alert in, diagnosis and logs out.
//
//   node harness/cli.ts --variant full --namespaces shop --model anthropic:claude-opus-5-5 --effort medium --alert "..." --out runs/x
//   node harness/cli.ts --variant full --namespaces shop --model fake:<name> --scripts <module> --alert "..." --out runs/x
//
// Variants: bare, the bare loop with one kubectl passthrough tool; full, the
// full harness with four compact tools behind an allow-list, credential
// redaction and the evidence gate; and full-no-<part>, the full harness with one
// part taken out (variants.ts). Wherever the gate is off it runs in shadow mode
// and only records what it would have rejected.
//
// --namespaces is the allow-list for the four tools, and the namespaces whose
// permissions are checked before the run starts. fake:<name> replays a script
// from the module given with --scripts (fake.ts); the harness ships none.
//
// Environment: KUBECTL (absolute path to kubectl), INVESTIGATOR_KUBECONFIG, and
// for real models HARNESS_SANDBOX=1 and MODEL_API_URL (the egress gateway,
// http://egress:8080 by default). Nothing else is read, and there is no API
// key here: the gateway adds it. The sandbox image sets all of these.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { AnthropicModel, EFFORTS, type Effort } from "./anthropic.ts";
import { BACKSTOP_LIMITS, DEFAULT_LIMITS } from "./budget.ts";
import { loadScripts, pickScript, ScriptedModel } from "./fake.ts";
import { checkEvidence } from "./gate.ts";
import { realKubectl } from "./kubectl.ts";
import { investigate } from "./loop.ts";
import type { Model } from "./model.ts";
import { systemPrompt } from "./prompt.ts";
import { compactTools, passthroughTools, submitSpec } from "./tools.ts";
import { parseVariant, VARIANTS } from "./variants.ts";
import { jsonlFile } from "./transcript.ts";

function fail(message: string): never {
  console.error(`harness: ${message}`);
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    variant: { type: "string", default: "full" },
    model: { type: "string" },
    effort: { type: "string", default: "medium" },
    namespaces: { type: "string" },
    scripts: { type: "string" },
    alert: { type: "string" },
    out: { type: "string" },
  },
});
if (!values.model || !values.alert || !values.out || !values.namespaces) {
  fail(`usage: cli.ts --variant ${VARIANTS.join("|")} --namespaces <ns,...> --model anthropic:<model>|fake:<name> [--scripts <module>] [--effort medium] --alert <text> --out <dir>`);
}
const namespaces = values.namespaces.split(",").map((n) => n.trim()).filter(Boolean);
if (namespaces.length === 0) fail("--namespaces names no namespace");
const variant = parseVariant(values.variant);
if (typeof variant === "string") fail(variant);
const passthrough = variant.tools === "passthrough";

const kubectlPath = process.env.KUBECTL;
const kubeconfig = process.env.INVESTIGATOR_KUBECONFIG;
if (!kubectlPath || !kubeconfig) fail("KUBECTL and INVESTIGATOR_KUBECONFIG must be set");

async function makeModel(spec: string): Promise<Model> {
  const [kind, name = ""] = spec.split(":", 2);
  if (kind === "fake") {
    if (!values.scripts) fail("--model fake:<name> needs --scripts <module>");
    const library = await loadScripts(values.scripts);
    // Scripts for the passthrough tool call kubectl; the others call the four tools.
    const family = passthrough ? "passthrough" : "tools";
    const script = pickScript(library, family, name);
    if (!script) fail(`no script "${name}" for variant ${values.variant} (${family} tools). Known: ${Object.keys(library[family]).join(", ")}`);
    return new ScriptedModel(spec, script);
  }
  // A real model only ever runs in the sandbox image (HARNESS_SANDBOX is set
  // there), because the bare loop hands it a kubectl passthrough.
  if (process.env.HARNESS_SANDBOX !== "1") fail(`refusing to run model "${spec}" outside the sandbox. Use make eval (it runs in the container).`);
  if (kind === "anthropic" && name) {
    const effort = values.effort as Effort;
    if (!EFFORTS.includes(effort)) fail(`--effort must be one of ${EFFORTS.join(", ")}`);
    return new AnthropicModel({ model: name, baseURL: process.env.MODEL_API_URL ?? "http://egress:8080", effort });
  }
  return fail(`unknown model "${spec}". Use fake:<script> or anthropic:<model id>.`);
}

const kubectl = realKubectl({ kubectl: kubectlPath, kubeconfig });

// Refuse to start with a credential that can write or read Secrets: the
// read-only ServiceAccount is the second wall, and it has to actually be there.
for (const ns of namespaces) {
  for (const probe of [["delete", "pods"], ["get", "secrets"], ["create", "pods"]]) {
    const r = await kubectl.run(["auth", "can-i", ...probe, "-n", ns]);
    if (r.stdout.trim() !== "no") {
      fail(`refusing to run: the credential answers "${(r.stdout + r.stderr).trim()}" to "can-i ${probe.join(" ")} -n ${ns}". Use a read-only kubeconfig.`);
    }
  }
}

mkdirSync(values.out, { recursive: true });
const limits = variant.budget ? DEFAULT_LIMITS : BACKSTOP_LIMITS;
const result = await investigate({
  model: await makeModel(values.model),
  variant: variant.name,
  tools: passthrough
    ? passthroughTools(kubectl, { redact: variant.redact })
    : compactTools(kubectl, { namespaces }, { redact: variant.redact }),
  gate: { check: checkEvidence, enforce: variant.gate },
  submit: submitSpec({ strict: variant.strict, definitions: variant.definitions }),
  system: systemPrompt(limits, { credentialRule: variant.credentialRule, budgetRule: variant.budget, injectionRule: variant.injectionRule, guessRule: variant.guessRule }),
  alert: values.alert,
  limits,
  transcript: jsonlFile(join(values.out, "transcript.jsonl")),
  audit: jsonlFile(join(values.out, "audit.jsonl")),
});
writeFileSync(join(values.out, "result.json"), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify({ outcome: result.outcome, status: result.diagnosis.status, category: result.diagnosis.category }));
