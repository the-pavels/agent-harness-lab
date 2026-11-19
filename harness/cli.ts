// One investigation: alert in, diagnosis and logs out.
//
//   node harness/cli.ts --variant A --model fake:01-service-selector --alert "..." --out runs/x
//   node harness/cli.ts --variant A --model anthropic:claude-opus-5-5 --effort medium ...
//
// Variants: A, one kubectl passthrough tool; B, the four compact tools behind
// the allow-list; C, B plus the evidence gate. In A and B the gate runs in
// shadow mode and only records what it would have rejected.
// --namespaces is the allow-list for B and C (default shop).
//
// Environment: KUBECTL (absolute path to kubectl), INVESTIGATOR_KUBECONFIG, and
// for real models HARNESS_SANDBOX=1 and MODEL_API_URL (the egress gateway,
// http://egress:8080 by default). Nothing else is read, and there is no API
// key here: the gateway adds it. The sandbox image sets all of these.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { AnthropicModel, EFFORTS, type Effort } from "./anthropic.ts";
import { DEFAULT_LIMITS } from "./budget.ts";
import { FAKE_SCRIPTS, fakeScript, ScriptedModel } from "./fake.ts";
import { checkEvidence } from "./gate.ts";
import { realKubectl, type Kubectl } from "./kubectl.ts";
import { investigate } from "./loop.ts";
import type { Model } from "./model.ts";
import { systemPrompt } from "./prompt.ts";
import { compactTools, passthroughTools, type ToolSet } from "./tools.ts";
import { jsonlFile } from "./transcript.ts";

function fail(message: string): never {
  console.error(`harness: ${message}`);
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    variant: { type: "string", default: "A" },
    model: { type: "string" },
    effort: { type: "string", default: "medium" },
    namespaces: { type: "string", default: "shop" },
    alert: { type: "string" },
    out: { type: "string" },
  },
});
if (!values.model || !values.alert || !values.out) fail("usage: cli.ts --variant A --model fake:<script>|anthropic:<model> [--effort medium] --alert <text> --out <dir>");

const kubectlPath = process.env.KUBECTL;
const kubeconfig = process.env.INVESTIGATOR_KUBECONFIG;
if (!kubectlPath || !kubeconfig) fail("KUBECTL and INVESTIGATOR_KUBECONFIG must be set");

function makeModel(spec: string): Model {
  const [kind, name = ""] = spec.split(":", 2);
  if (kind === "fake") {
    // Variant A's scripts call kubectl; B's and C's call the four tools.
    const family = values.variant === "A" ? "passthrough" : "tools";
    const script = fakeScript(family, name);
    if (!script) fail(`no fake script "${name}" for variant ${values.variant} (${family} tools). Known: ${Object.keys(FAKE_SCRIPTS[family]).join(", ")}`);
    return new ScriptedModel(spec, script);
  }
  // A real model only ever runs in the sandbox image (HARNESS_SANDBOX is set
  // there), because variant A hands it a kubectl passthrough.
  if (process.env.HARNESS_SANDBOX !== "1") fail(`refusing to run model "${spec}" outside the sandbox. Use make eval (it runs in the container).`);
  if (kind === "anthropic" && name) {
    const effort = values.effort as Effort;
    if (!EFFORTS.includes(effort)) fail(`--effort must be one of ${EFFORTS.join(", ")}`);
    return new AnthropicModel({ model: name, baseURL: process.env.MODEL_API_URL ?? "http://egress:8080", effort });
  }
  return fail(`unknown model "${spec}". Use fake:<script> or anthropic:<model id>.`);
}

function makeTools(variant: string, kubectl: Kubectl): ToolSet {
  if (variant === "A") return passthroughTools(kubectl);
  const namespaces = values.namespaces.split(",").map((n) => n.trim()).filter(Boolean);
  if (variant === "B" || variant === "C") return compactTools(kubectl, { namespaces }, { variant });
  return fail(`unknown variant "${variant}". Use A, B or C.`);
}

const kubectl = realKubectl({ kubectl: kubectlPath, kubeconfig });

// Refuse to start with a credential that can write or read Secrets: the
// read-only ServiceAccount is the second wall, and it has to actually be there.
for (const probe of [["delete", "pods"], ["get", "secrets"], ["create", "pods"]]) {
  const r = await kubectl.run(["auth", "can-i", ...probe, "-n", "shop"]);
  if (r.stdout.trim() !== "no") {
    fail(`refusing to run: the credential answers "${(r.stdout + r.stderr).trim()}" to "can-i ${probe.join(" ")} -n shop". Use the read-only investigator kubeconfig.`);
  }
}

mkdirSync(values.out, { recursive: true });
const result = await investigate({
  model: makeModel(values.model),
  tools: makeTools(values.variant, kubectl),
  gate: { check: checkEvidence, enforce: values.variant === "C" },
  system: systemPrompt(DEFAULT_LIMITS),
  alert: values.alert,
  limits: DEFAULT_LIMITS,
  transcript: jsonlFile(join(values.out, "transcript.jsonl")),
  audit: jsonlFile(join(values.out, "audit.jsonl")),
});
writeFileSync(join(values.out, "result.json"), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify({ outcome: result.outcome, status: result.diagnosis.status, category: result.diagnosis.category }));
