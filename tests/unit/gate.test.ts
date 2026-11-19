// The evidence gate (full harness).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Diagnosis } from "../../harness/diagnosis.ts";
import { checkEvidence } from "../../harness/gate.ts";

// The loop stores results without their "call_id: tN" line.
const RESULT = "Name: checkout-6c9-abc\n    State:          Waiting\n      Reason:       ImagePullBackOff";
const evidence = new Map([
  ["t1", { text: "NAME READY\ncheckout-6c9-abc 0/1", ok: true }],
  ["t2", { text: RESULT, ok: true }],
  ["t3", { text: 'kubectl failed: Error from server (NotFound): deployments.apps "invented" not found', ok: false }],
]);

const diagnosis = (over: Partial<Diagnosis> = {}): Diagnosis => ({
  status: "diagnosed",
  category: "image_pull",
  resource: { kind: "Deployment", namespace: "shop", name: "checkout" },
  summary: "checkout can't pull its image.",
  evidence: [{ call_id: "t2", quote: "Reason:       ImagePullBackOff" }],
  suggested_next_step: "Fix the tag.",
  checked: ["pods"],
  ...over,
});

test("an exact quote from a real result passes", () => {
  assert.deepEqual(checkEvidence(diagnosis(), evidence), []);
});

test("a quote changed by one character fails, and the message says spacing counts", () => {
  const problems = checkEvidence(diagnosis({ evidence: [{ call_id: "t2", quote: "Reason:      ImagePullBackOff" }] }), evidence);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /not in result t2\. Copy it exactly, character for character; spaces count\./);
});

test("an unknown call id fails, and so does one that isn't an executed command's result", () => {
  // The loop only puts executed results in the map: a denial, an invalid call
  // or a rejected submit (which may repeat the model's own words) is never there.
  const problems = checkEvidence(diagnosis({ evidence: [{ call_id: "t9", quote: "anything" }] }), evidence);
  assert.match(problems.join(), /no result with call_id "t9" from a command that ran/);
});

test("a diagnosed answer needs evidence; no_fault_found and inconclusive don't", () => {
  assert.match(checkEvidence(diagnosis({ evidence: [] }), evidence).join(), /needs at least one quote/);
  assert.deepEqual(checkEvidence(diagnosis({ status: "inconclusive", category: null, resource: null, evidence: [] }), evidence), []);
});

test("the blamed object must appear in a successful result, not only in a NotFound error", () => {
  const invented = diagnosis({ resource: { kind: "Deployment", namespace: "shop", name: "invented" } });
  assert.match(checkEvidence(invented, evidence).join(), /Deployment "invented" doesn't appear in any successful tool result/);
});

test("trivial quotes don't count: empty, a few characters, or only spaces", () => {
  for (const quote of ["", "0", "Reason:", "        ", "0/1   "]) {
    const problems = checkEvidence(diagnosis({ evidence: [{ call_id: "t2", quote }] }), evidence);
    assert.match(problems.join(), /too short/, JSON.stringify(quote));
  }
});
