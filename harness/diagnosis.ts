// The diagnosis: the only way a run ends successfully. One zod definition
// gives the TypeScript type, the runtime check and the JSON Schema the model
// sees in the submit_diagnosis tool. The tool is strict, so the API makes the
// model's input match that schema; the zod check still runs on every submit.
import { z } from "zod";

export const STATUSES = ["diagnosed", "no_fault_found", "inconclusive"] as const;

export const CATEGORIES = [
  "image_pull",
  "missing_config_object",
  "app_crash",
  "oom_killed",
  "probe_failure",
  "service_selector_mismatch",
  "unschedulable",
  "storage_unbound",
  "wrong_config_value",
  "other",
] as const;

// An enum, so a right answer is never failed over "deployment" vs "Deployment".
export const KINDS = [
  "Pod",
  "Deployment",
  "ReplicaSet",
  "StatefulSet",
  "DaemonSet",
  "Job",
  "Service",
  "EndpointSlice",
  "PersistentVolumeClaim",
  "ConfigMap",
] as const;

export const Evidence = z.object({
  call_id: z.string().describe('The call_id printed at the top of the tool result the quote comes from, for example "t3".'),
  quote: z.string().min(1).describe("Text copied exactly, character for character, from that tool result."),
});

export const Resource = z.object({
  kind: z.enum(KINDS),
  namespace: z.string().min(1),
  name: z.string().min(1),
});

export const Diagnosis = z.object({
  status: z.enum(STATUSES).describe(
    "diagnosed: you found the cause. no_fault_found: you checked the alert's claim and it is not true. " +
      "inconclusive: the tools cannot show the cause, or you ran out of budget.",
  ),
  // Each category defined, because the names alone leave room for two readings:
  // a ConfigMap that exists but lacks a setting is not a missing config object.
  category: z.enum(CATEGORIES).nullable().describe(
    "The kind of fault. Null unless status is diagnosed. Use the most specific category that fits. " +
      "image_pull: the image can't be pulled, so the container never starts. " +
      "missing_config_object: the container can't be created because a ConfigMap or Secret the pod spec references doesn't exist. " +
      "app_crash: the container starts, then exits with an error. Use this whenever the container exits or enters CrashLoopBackOff (unless oom_killed), even if the exit is caused by a missing or bad env var or config setting. " +
      "oom_killed: the container is killed for using more memory than its limit. " +
      "probe_failure: the app keeps running but fails its liveness or readiness probe. " +
      "service_selector_mismatch: a Service's selector doesn't match the pods that should serve it. " +
      "unschedulable: pods stay Pending because no node can take them. " +
      "storage_unbound: a PersistentVolumeClaim stays unbound, so the pods that mount it can't start. " +
      "wrong_config_value: the app keeps running and does not exit or crash-loop, but a setting it reads (an address, port, name or credential) is wrong, so its requests fail. If the container exits on startup, use app_crash instead. " +
      "other: a fault none of these describe.",
  ),
  resource: Resource.nullable().describe("The object at fault. Required when status is diagnosed."),
  summary: z.string().min(1).describe("One or two sentences a person on call can act on. Name the specific cause."),
  evidence: z.array(Evidence).describe("Exact quotes from tool results that support the diagnosis."),
  suggested_next_step: z.string().describe("What a person should check or change next. Plain text, no commands to paste."),
  checked: z.array(z.string()).describe("What you inspected, in a few words each."),
});

export type Diagnosis = z.infer<typeof Diagnosis>;

export type DiagnosisCheck = { ok: true; diagnosis: Diagnosis } | { ok: false; problems: string[] };

/** Schema check plus the rules the schema can't express. */
export function checkDiagnosis(input: unknown): DiagnosisCheck {
  const parsed = Diagnosis.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues.map((i) => `${i.path.join(".") || "(top level)"}: ${i.message}`),
    };
  }
  const d = parsed.data;
  const problems: string[] = [];
  if (d.status === "diagnosed") {
    if (d.category === null) problems.push("category: required when status is diagnosed");
    if (d.resource === null) problems.push("resource: required when status is diagnosed");
  } else if (d.category !== null) {
    problems.push(`category: must be null when status is ${d.status}`);
  }
  return problems.length ? { ok: false, problems } : { ok: true, diagnosis: d };
}

/** What the harness reports when the model never submits a valid diagnosis. */
export function harnessInconclusive(reason: string, checked: string[]): Diagnosis {
  return {
    status: "inconclusive",
    category: null,
    resource: null,
    summary: `The harness ended the run: ${reason}. The model did not submit a valid diagnosis.`,
    evidence: [],
    suggested_next_step: "Investigate by hand. The transcript shows what was checked.",
    checked,
  };
}

// Strict tools don't take string length limits (minLength), so they come out of
// the schema the model sees; zod still enforces them in checkDiagnosis.
function withoutLengthLimits(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutLengthLimits);
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== "minLength" && k !== "maxLength").map(([k, x]) => [k, withoutLengthLimits(x)]));
}
function modelSchema(d: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(d);
  return withoutLengthLimits(schema) as Record<string, unknown>;
}
export const DIAGNOSIS_JSON_SCHEMA = modelSchema(Diagnosis);

// The same schema with the category field as it was before each category got a
// definition: names only. For the full-no-definitions variant (variants.ts).
export const DIAGNOSIS_JSON_SCHEMA_NO_DEFINITIONS = modelSchema(
  Diagnosis.extend({ category: z.enum(CATEGORIES).nullable().describe("The kind of fault. Null unless status is diagnosed.") }),
);
