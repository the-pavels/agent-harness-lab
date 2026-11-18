// The diagnosis: the only way a run ends successfully. One zod definition
// gives the TypeScript type, the runtime check and the JSON Schema the model
// sees in the submit_diagnosis tool.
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
  category: z.enum(CATEGORIES).nullable().describe("The kind of fault. Null unless status is diagnosed."),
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

const { $schema: _ignored, ...schema } = z.toJSONSchema(Diagnosis);
export const DIAGNOSIS_JSON_SCHEMA: Record<string, unknown> = schema;
