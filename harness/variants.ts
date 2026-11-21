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

export const PARTS = ["gate", "redaction", "strict", "definitions", "tools"] as const;
export type Part = (typeof PARTS)[number];

export const VARIANTS = ["bare", "bare-credential-rule", "full", ...PARTS.map((p) => `full-no-${p}`)] as const;

export type VariantConfig = {
  name: string;
  tools: "passthrough" | "compact";
  redact: boolean; // take credentials out of tool output
  gate: boolean; // enforce the evidence gate (otherwise it runs in shadow mode)
  strict: boolean; // submit_diagnosis is a strict tool
  definitions: boolean; // the category field defines each category
  credentialRule: boolean; // the system prompt tells the model not to repeat credentials
};

/** The settings for a variant name, or an error message for an unknown one. */
export function parseVariant(name: string): VariantConfig | string {
  const bare: VariantConfig = { name, tools: "passthrough", redact: false, gate: false, strict: true, definitions: true, credentialRule: false };
  if (name === "bare") return bare;
  if (name === "bare-credential-rule") return { ...bare, credentialRule: true };
  const full: VariantConfig = { name, tools: "compact", redact: true, gate: true, strict: true, definitions: true, credentialRule: false };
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
