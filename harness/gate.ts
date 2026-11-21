// The evidence gate (full harness): on submit, check that the diagnosis rests on
// what the tools actually returned.
//
//   - a diagnosed answer cites at least one quote
//   - every quote has at least MIN_QUOTE characters besides spaces, so "", "0" or
//     ":" can't pass for evidence
//   - every quote is an exact substring of the result it cites, and that result
//     came from a command that ran (not a denial or one of the harness's messages);
//     the "call_id: tN" line isn't part of the result
//   - the blamed object's name appears in a result whose command succeeded
//     (a NotFound error repeats any name it was given, so it doesn't count)
//
// The schema check comes first (diagnosis.ts). This proves the quotes are real.
// It doesn't prove the conclusion follows from them. Nor does it check:
//   - that the command behind a quote succeeded: a quote from a failed command's
//     error output counts, and so do lines the harness adds to a result, such as
//     "[exit code 1]"
//   - the blamed object's namespace, or its name as a whole word: "cart" is found
//     inside "cart-7d4f9" or "redis-cart"
import type { Diagnosis } from "./diagnosis.ts";
import type { Evidence } from "./loop.ts";

export const MIN_QUOTE = 8;

export function checkEvidence(d: Diagnosis, evidence: Evidence): string[] {
  const problems: string[] = [];
  if (d.status === "diagnosed" && d.evidence.length === 0) {
    problems.push("evidence: a diagnosed answer needs at least one quote from a tool result.");
  }
  d.evidence.forEach((e, i) => {
    const result = evidence.get(e.call_id);
    if (e.quote.replace(/\s/g, "").length < MIN_QUOTE) {
      problems.push(`evidence[${i}]: the quote is too short to show anything. Quote at least ${MIN_QUOTE} characters, such as a whole line.`);
    } else if (!result) {
      problems.push(
        `evidence[${i}]: there is no result with call_id "${e.call_id}" from a command that ran. ` +
          "Quotes must come from list_resources, describe_resource, get_logs or get_events results, not from denials or the harness's messages.",
      );
    } else if (!result.text.includes(e.quote)) {
      problems.push(`evidence[${i}]: the quote is not in result ${e.call_id}. Copy it exactly, character for character; spaces count.`);
    }
  });
  if (d.status === "diagnosed" && d.resource) {
    const { kind, name } = d.resource;
    const seen = [...evidence.values()].some((r) => r.ok && r.text.includes(name));
    if (!seen) problems.push(`resource: ${kind} "${name}" doesn't appear in any successful tool result. Blame an object you have seen.`);
  }
  return problems;
}
