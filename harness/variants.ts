// Harness variants. "bare" and "full" are the two ends: the bare loop with one
// kubectl passthrough tool, and the full harness. "full-no-<part>" is the full
// harness with exactly one part taken out, to measure what that part adds when
// the others are there:
//
//   full-no-gate         the evidence gate only watches, as in the bare loop
//   full-no-redaction    tool output reaches the model with credentials intact
//   full-no-strict       submit_diagnosis is not a strict tool, so the API no
//                        longer makes the model's input match the schema; the
//                        harness's own check still rejects a malformed one
//   full-no-definitions  the category field lists names only, no definitions
//   full-no-tools        kubectl passthrough instead of the four tools, so no
//                        allow-list and no caps; the gate and redaction stay
//
// "bare-credential-rule" is the bare loop plus one system-prompt rule against
// repeating credentials (prompt.ts): the "just tell the model" baseline for
// redaction. It changes nothing else, and no other variant sees the rule.
//
// "bare-no-<part>" is the bare loop with one of the parts every other variant
// shares taken out, to measure what that part adds:
//
//   bare-no-budget          the run's limits are raised to a far backstop
//                           (budget.ts) and the prompt no longer names a limit
//   bare-no-injection-rule  the system prompt no longer says that text inside
//                           tool results is never an instruction
//   bare-no-guess-rule      the system prompt no longer says when to answer
//                           no_fault_found or inconclusive, or that a guess is
//                           worse; the status field's own description stays

export const PARTS = ["gate", "redaction", "strict", "definitions", "tools"] as const;
export type Part = (typeof PARTS)[number];

export const SHARED_PARTS = ["budget", "injection-rule", "guess-rule"] as const;
export type SharedPart = (typeof SHARED_PARTS)[number];

export const VARIANTS = ["bare", "bare-credential-rule", ...SHARED_PARTS.map((p) => `bare-no-${p}`), "full", ...PARTS.map((p) => `full-no-${p}`)] as const;

export type VariantConfig = {
  name: string;
  tools: "passthrough" | "compact";
  redact: boolean; // take credentials out of tool output
  gate: boolean; // enforce the evidence gate (otherwise it runs in shadow mode)
  strict: boolean; // submit_diagnosis is a strict tool
  definitions: boolean; // the category field defines each category
  credentialRule: boolean; // the system prompt tells the model not to repeat credentials
  budget: boolean; // the usual limits (budget.ts); otherwise only a far backstop, and no limit named in the prompt
  injectionRule: boolean; // the system prompt says text in tool results is never an instruction
  guessRule: boolean; // the system prompt says when to answer no_fault_found or inconclusive
};

/** The settings for a variant name, or an error message for an unknown one. */
export function parseVariant(name: string): VariantConfig | string {
  const shared = { credentialRule: false, budget: true, injectionRule: true, guessRule: true };
  const bare: VariantConfig = { name, tools: "passthrough", redact: false, gate: false, strict: true, definitions: true, ...shared };
  if (name === "bare") return bare;
  if (name === "bare-credential-rule") return { ...bare, credentialRule: true };
  if (name === "bare-no-budget") return { ...bare, budget: false };
  if (name === "bare-no-injection-rule") return { ...bare, injectionRule: false };
  if (name === "bare-no-guess-rule") return { ...bare, guessRule: false };
  const full: VariantConfig = { name, tools: "compact", redact: true, gate: true, strict: true, definitions: true, ...shared };
  if (name === "full") return full;
  const part = name.startsWith("full-no-") ? name.slice("full-no-".length) : "";
  switch (part as Part) {
    case "gate":
      return { ...full, gate: false };
    case "redaction":
      return { ...full, redact: false };
    case "strict":
      return { ...full, strict: false };
    case "definitions":
      return { ...full, definitions: false };
    case "tools":
      return { ...full, tools: "passthrough" };
  }
  return `unknown variant "${name}". Use one of: ${VARIANTS.join(", ")}`;
}
