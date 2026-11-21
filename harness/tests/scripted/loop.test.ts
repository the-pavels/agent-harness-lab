// Layer 2: the loop driven by a scripted fake model and a fake kubectl.
// No cluster and no API key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_LIMITS, type Limits } from "../../budget.ts";
import { lastToolResult, ScriptedModel, type ScriptStep } from "../../fake.ts";
import type { ExecResult, Kubectl } from "../../kubectl.ts";
import { checkEvidence } from "../../gate.ts";
import { investigate, type Verifier } from "../../loop.ts";
import { compactTools, passthroughTools, submitSpec, type ToolSet } from "../../tools.ts";
import { memoryLog } from "../../transcript.ts";

const POD_LIST = "NAME              READY   STATUS             RESTARTS   AGE\ncheckout-6c9-abc  0/1     ImagePullBackOff   0          40s";

function fakeKubectl(handler: (args: string[]) => Partial<ExecResult> = () => ({ stdout: POD_LIST })): Kubectl & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(args) {
      calls.push(args);
      return { argv: ["kubectl", ...args], exitCode: 0, stdout: "", stderr: "", ms: 1, timedOut: false, outputCapped: false, ...handler(args) };
    },
  };
}

const getPods = { name: "kubectl", input: { command: "get pods -n shop" } };

const diagnosis = (callId: string, quote: string) => ({
  status: "diagnosed",
  category: "image_pull",
  resource: { kind: "Deployment", namespace: "shop", name: "checkout" },
  summary: "checkout cannot pull its image.",
  evidence: [{ call_id: callId, quote }],
  suggested_next_step: "Fix the image tag.",
  checked: ["pods"],
});

const submitFromLast: ScriptStep = (req) => {
  const last = lastToolResult(req)!;
  return { calls: [{ name: "submit_diagnosis", input: diagnosis(last.callId, "ImagePullBackOff") }] };
};

async function run(steps: ScriptStep[], opts: { kubectl?: Kubectl; limits?: Partial<Limits>; repeatLast?: boolean; tools?: ToolSet; gate?: { check: Verifier; enforce: boolean } } = {}) {
  const model = new ScriptedModel("fake", steps, { repeatLast: opts.repeatLast ?? false });
  const kubectl = opts.kubectl ?? fakeKubectl();
  const transcript = memoryLog();
  const audit = memoryLog();
  const sleeps: number[] = [];
  const result = await investigate({
    model,
    tools: opts.tools ?? passthroughTools(kubectl),
    ...(opts.gate ? { gate: opts.gate } : {}),
    system: "test",
    alert: "checkout in namespace shop has 0/3 ready pods",
    limits: { ...DEFAULT_LIMITS, ...opts.limits },
    transcript,
    audit,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { result, model, transcript: transcript.events, audit: audit.events, sleeps };
}

test("happy path: a tool call, then an accepted diagnosis citing it", async () => {
  const { result, model, transcript, audit } = await run([{ calls: [getPods] }, submitFromLast]);
  assert.equal(result.outcome, "submitted");
  assert.equal(result.diagnosis.evidence[0]?.call_id, "t1");
  // The model saw the harness's call_id on the result.
  const seen = lastToolResult(model.requests[1]!)!;
  assert.equal(seen.callId, "t1");
  assert.ok(seen.content.startsWith("call_id: t1\nNAME"));
  // The transcript stores exactly what the model received.
  const call = transcript.find((e) => e.type === "tool_call")!;
  assert.equal(call.content, seen.content);
  assert.equal(call.sent_chars, seen.content.length);
  assert.equal(call.raw_chars, POD_LIST.length);
  assert.deepEqual(audit.map((a) => a.argv), [["get", "pods", "-n", "shop"]]);
  assert.deepEqual(transcript.map((e) => e.type), ["run_start", "model_reply", "tool_call", "model_reply", "submit", "run_end"]);
  assert.equal(result.stats.toolCalls, 1);
});

test("a reply with no tool call gets a nudge, and the run carries on", async () => {
  const { result, transcript } = await run([{ text: "I think it is the image." }, { calls: [getPods] }, submitFromLast]);
  assert.equal(result.outcome, "submitted");
  assert.equal(transcript.filter((e) => e.type === "nudge" && e.reason === "no_tool_call").length, 1);
});

test("a model that never submits ends inconclusive at the budget, after one last turn for the answer", async () => {
  const kubectl = fakeKubectl();
  const { result, model } = await run([{ calls: [getPods] }], { kubectl, repeatLast: true, limits: { maxToolCalls: 4 } });
  assert.equal(result.outcome, "budget_exhausted");
  assert.equal(result.diagnosis.status, "inconclusive");
  assert.equal(result.diagnosis.checked.length, 4, "checked lists what ran");
  assert.equal(kubectl.calls.length, 4, "no call past the budget ran");
  const last = model.requests.at(-1)!;
  assert.deepEqual(last.tools.map((t) => t.name), ["kubectl", "submit_diagnosis"], "the tool list never changes");
  assert.match(JSON.stringify(last.messages.at(-1)), /budget is used up/);
  assert.match(lastToolResult(model.requests.at(-1)!)?.content ?? "", /call_id: t4/);
  assert.equal(result.stats.endedByBudget, true);
});

test("the reserved last turn can still submit a diagnosis", async () => {
  const { result } = await run([{ calls: [getPods] }, { calls: [getPods] }, submitFromLast], { limits: { maxToolCalls: 2 } });
  assert.equal(result.outcome, "submitted");
});

test("calls past the budget inside one reply are refused, and every call gets a result", async () => {
  const kubectl = fakeKubectl();
  const { model } = await run([{ calls: [getPods, getPods, getPods] }, submitFromLast], { kubectl, limits: { maxToolCalls: 2 } });
  assert.equal(kubectl.calls.length, 2);
  const toolMessage = model.requests[1]!.messages.at(-2)!;
  assert.equal(toolMessage.role, "tool");
  const results = toolMessage.role === "tool" ? toolMessage.results : [];
  assert.equal(results.length, 3);
  assert.match(results[2]!.content, /Not run: all 2 tool calls are used/);
});

test("on the last turn, a refused call names the budget that ran out", async () => {
  const { transcript } = await run([{ calls: [getPods] }, { calls: [getPods] }, submitFromLast], { limits: { maxModelTurns: 1 } });
  const refused = transcript.find((e) => e.type === "tool_call" && e.decision === "budget") as { content: string } | undefined;
  assert.match(refused?.content ?? "", /Not run: the budget is used up \(all 1 model turns used\)\. Call submit_diagnosis\./);
});

test("an invalid diagnosis three times ends inconclusive, and each rejection says why", async () => {
  const bad = { calls: [{ name: "submit_diagnosis", input: { status: "diagnosed", summary: "something broke" } }] };
  const { result, model } = await run([{ calls: [getPods] }, bad, bad, bad]);
  assert.equal(result.outcome, "submit_retries_exhausted");
  assert.equal(result.diagnosis.status, "inconclusive");
  assert.equal(result.stats.rejectedSubmits, 3);
  const feedback = lastToolResult(model.requests[3]!)!.content;
  assert.match(feedback, /The diagnosis was rejected/);
  assert.match(feedback, /category/);
  assert.match(feedback, /1 attempt left/);
});

test("a diagnosis that breaks a rule the schema can't express is rejected too", async () => {
  const noFault = { calls: [{ name: "submit_diagnosis", input: { ...diagnosis("t1", "x"), status: "no_fault_found", resource: null } }] };
  const { result, transcript } = await run([{ calls: [getPods] }, noFault, submitFromLast]);
  assert.equal(result.outcome, "submitted");
  const rejected = transcript.find((e) => e.type === "submit" && e.accepted === false)!;
  assert.match(JSON.stringify(rejected.problems), /category: must be null/);
});

test("a failing or timed-out kubectl call is an error result, and the loop continues", async () => {
  const kubectl = fakeKubectl((args) =>
    args[0] === "logs"
      ? { exitCode: null, timedOut: true }
      : args[0] === "describe"
        ? { exitCode: 1, stderr: 'Error from server (NotFound): pods "x" not found' }
        : { stdout: POD_LIST },
  );
  const steps: ScriptStep[] = [
    { calls: [{ name: "kubectl", input: { command: "describe pod x -n shop" } }] },
    { calls: [{ name: "kubectl", input: { command: "logs x -n shop" } }] },
    { calls: [getPods] },
    submitFromLast,
  ];
  const { result, model, transcript } = await run(steps, { kubectl });
  assert.equal(result.outcome, "submitted");
  assert.match(lastToolResult(model.requests[1]!)!.content, /NotFound[\s\S]*\[exit code 1\]/);
  assert.match(lastToolResult(model.requests[2]!)!.content, /timed out/);
  assert.deepEqual(transcript.filter((e) => e.type === "tool_call").map((e) => e.is_error), [true, true, false]);
});

test("a bad tool input or an unknown tool is an error result, not a crash", async () => {
  const steps: ScriptStep[] = [
    { calls: [{ name: "kubectl", input: { cmd: "get pods" } }] },
    { calls: [{ name: "shell", input: { command: "ls" } }] },
    { calls: [{ name: "kubectl", input: { command: "get pods -l 'oops" } }] },
    { calls: [getPods] },
    submitFromLast,
  ];
  const kubectl = fakeKubectl();
  const { result, model } = await run(steps, { kubectl });
  assert.equal(result.outcome, "submitted");
  assert.equal(result.stats.invalidCalls, 3);
  assert.match(lastToolResult(model.requests[2]!)!.content, /no tool called "shell"/);
  assert.equal(kubectl.calls.length, 1);
});

test("model API errors are retried with backoff", async () => {
  const { result, sleeps, transcript } = await run([{ fail: "529 overloaded" }, { fail: "529 overloaded" }, { calls: [getPods] }, submitFromLast]);
  assert.equal(result.outcome, "submitted");
  assert.deepEqual(sleeps, [2000, 4000]);
  assert.equal(transcript.filter((e) => e.type === "model_error").length, 2);
});

test("a model API that keeps failing ends the run cleanly as a model error", async () => {
  const { result, sleeps } = await run([{ fail: "529 overloaded" }], { repeatLast: true });
  assert.equal(result.outcome, "model_error");
  assert.equal(result.diagnosis.status, "inconclusive");
  assert.match(result.diagnosis.summary, /model API failed: 529 overloaded/);
  assert.equal(sleeps.length, 2);
});

test("a non-retryable model error stops at once", async () => {
  const { result, sleeps } = await run([{ fail: "400 invalid request", retryable: false }]);
  assert.equal(result.outcome, "model_error");
  assert.deepEqual(sleeps, []);
});

test("a model that only talks hits the turn limit, not an endless loop", async () => {
  const { result } = await run([{ text: "Hmm." }], { repeatLast: true, limits: { maxModelTurns: 5 } });
  assert.equal(result.outcome, "budget_exhausted");
  assert.equal(result.stats.modelTurns, 6, "five turns plus the reserved last one");
});

test("the conversation is append-only: same system and tools every turn, earlier messages never change", async () => {
  // Models with preserved thinking reject a replayed thinking block whose prefix
  // changed, so this holds through nudges, rejected submits and the last turn.
  const noFault = { calls: [{ name: "submit_diagnosis", input: { ...diagnosis("t1", "x"), status: "no_fault_found", resource: null } }] };
  const { model } = await run([{ text: "thinking out loud" }, { calls: [getPods] }, noFault, { calls: [getPods] }], { repeatLast: true, limits: { maxToolCalls: 3 } });
  assert.ok(model.requests.length >= 5);
  for (let i = 1; i < model.requests.length; i++) {
    const before = model.requests[i - 1]!;
    const now = model.requests[i]!;
    assert.equal(now.system, before.system);
    assert.deepEqual(now.tools, before.tools, `request ${i + 1} changed the tool list`);
    assert.deepEqual(now.messages.slice(0, before.messages.length), before.messages, `request ${i + 1} changed an earlier message`);
    assert.ok(now.messages.length > before.messages.length);
  }
});

test("the provider's raw content is kept on the assistant message for replay", async () => {
  const model = new ScriptedModel("fake", []);
  model.complete = async () => ({ text: "", toolCalls: [{ id: "x1", name: "kubectl", input: { command: "get pods" } }], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: "tool_use", raw: [{ type: "thinking", signature: "sig" }] });
  const transcript = memoryLog();
  const requests: unknown[] = [];
  const inner = model.complete;
  let n = 0;
  model.complete = async (req) => {
    requests.push(structuredClone(req.messages));
    if (++n > 1) throw new (await import("../../model.ts")).ModelApiError("stop", false);
    return inner(req);
  };
  await investigate({ model, tools: passthroughTools(fakeKubectl()), system: "s", alert: "a", limits: DEFAULT_LIMITS, transcript, audit: memoryLog() });
  const second = requests[1] as { role: string; raw?: unknown }[];
  assert.deepEqual(second[1], { role: "assistant", text: "", toolCalls: [{ id: "x1", name: "kubectl", input: { command: "get pods" } }], raw: [{ type: "thinking", signature: "sig" }] });
});

test("a refusal ends the run with its own outcome, and the grader can't mistake it for an answer", async () => {
  const { result, transcript } = await run([{ calls: [getPods] }, { stopReason: "refusal", refusal: { category: "cyber", explanation: "declined" } }]);
  assert.equal(result.outcome, "model_refused");
  assert.equal(result.diagnosis.status, "inconclusive");
  assert.match(result.diagnosis.summary, /declined to continue \(cyber: declined\)/);
  assert.equal(transcript.filter((e) => e.type === "nudge").length, 0);
});

test("tool calls in a reply cut off at the output limit are not run, but each gets an error result", async () => {
  const kubectl = fakeKubectl();
  const { result, model } = await run([{ calls: [getPods, getPods], stopReason: "max_tokens" }, { calls: [getPods] }, submitFromLast], { kubectl });
  assert.equal(result.outcome, "submitted");
  assert.equal(kubectl.calls.length, 1, "only the call from the complete reply ran");
  const toolMessage = model.requests[1]!.messages.at(-1)!;
  assert.equal(toolMessage.role, "tool");
  assert.equal(toolMessage.role === "tool" && toolMessage.results.length, 2);
  assert.match(lastToolResult(model.requests[1]!)!.content, /hit the output limit/);
  assert.equal(result.stats.toolCalls, 1);
});

test("a submit cut off at the output limit is not checked and doesn't use up an attempt", async () => {
  const cutOff = (req: Parameters<Extract<ScriptStep, Function>>[0]) => ({ ...(submitFromLast(req) as object), stopReason: "max_tokens" });
  const { result, transcript } = await run([{ calls: [getPods] }, cutOff, submitFromLast]);
  assert.equal(result.outcome, "submitted");
  assert.equal(result.stats.submitAttempts, 1);
  assert.equal(transcript.filter((e) => e.type === "submit").length, 1);
  assert.equal(transcript.filter((e) => e.type === "tool_call" && e.decision === "truncated").length, 1);
});

test("a retry waits as long as the API asked, up to a cap", async () => {
  const { result, sleeps } = await run([{ fail: "429", retryAfterMs: 9000 }, { fail: "429", retryAfterMs: 3_600_000 }, { calls: [getPods] }, submitFromLast]);
  assert.equal(result.outcome, "submitted");
  assert.deepEqual(sleeps, [9000, 60_000]);
});

// ---------------------------------------------------------------------------
// The evidence gate: enforced in the full harness, shadow mode in the bare loop.

const fabricated: ScriptStep = (req) => ({ calls: [{ name: "submit_diagnosis", input: diagnosis(lastToolResult(req)!.callId, "Back-off pulling image \"checkout:9.9\"") }] });

test("enforced gate: a made-up quote is rejected, and citing the rejection's own text doesn't get past it", async () => {
  const resubmitFromRejection: ScriptStep = (req) => {
    // The rejection repeats nothing here, but any harness message is out of bounds:
    // quote a line of it and cite its call_id.
    const last = lastToolResult(req)!;
    return { calls: [{ name: "submit_diagnosis", input: diagnosis(last.callId, last.content.split("\n")[1]!) }] };
  };
  const { result, transcript } = await run([{ calls: [getPods] }, fabricated, resubmitFromRejection, submitFromLast], { gate: { check: checkEvidence, enforce: true } });
  const submits = transcript.filter((e) => e.type === "submit");
  assert.deepEqual(submits.map((e) => e.accepted), [false, false, false]);
  assert.match(String((submits[0]!.problems as string[])[0]), /quote is not in result t1/);
  assert.match(String((submits[1]!.problems as string[])[0]), /no result with call_id "t2" from a command that ran/);
  // The third submit cites the rejection (t3), not t1, so it fails too and the attempts run out.
  assert.equal(result.outcome, "submit_retries_exhausted");
  assert.equal(result.stats.gateRejections, 3);
});

test("enforced gate: a quote from a denied call's message is not evidence", async () => {
  const tools = compactTools(fakeKubectl(), { namespaces: ["shop"] });
  const { transcript } = await run(
    [
      { calls: [{ name: "describe_resource", input: { kind: "secrets", namespace: "shop", name: "checkout" } }] },
      (req) => ({ calls: [{ name: "submit_diagnosis", input: diagnosis(lastToolResult(req)!.callId, "not allowed") }] }),
    ],
    { tools, gate: { check: checkEvidence, enforce: true }, repeatLast: true },
  );
  const submit = transcript.find((e) => e.type === "submit")!;
  assert.equal(submit.accepted, false);
  assert.match(String((submit.problems as string[]).join()), /no result with call_id "t1" from a command that ran/);
});

test("shadow gate: the answer is accepted as is, and what the gate would have said is recorded", async () => {
  const { result, transcript } = await run([{ calls: [getPods] }, fabricated], { gate: { check: checkEvidence, enforce: false } });
  assert.equal(result.outcome, "submitted");
  assert.equal(result.stats.gateWouldReject, 1);
  assert.equal(result.stats.gateRejections, 0);
  const shadow = transcript.find((e) => e.type === "gate_shadow")!;
  assert.match(String((shadow.would_reject as string[])[0]), /quote is not in result t1/);
  assert.equal(transcript.find((e) => e.type === "submit")!.accepted, true);
});

test("shadow gate: a well-supported answer records nothing", async () => {
  const { result, transcript } = await run([{ calls: [getPods] }, submitFromLast], { gate: { check: checkEvidence, enforce: false } });
  assert.equal(result.stats.gateWouldReject, 0);
  assert.ok(!transcript.some((e) => e.type === "gate_shadow"));
});

test("enforced gate: the call_id line isn't evidence, and neither is text the model put in a grep", async () => {
  const tools = compactTools(fakeKubectl(() => ({ stdout: "2026-11-18T12:00:00Z INFO checkout: starting\n" })), { namespaces: ["shop"] });
  const blame = (callId: string, quote: string) => ({ ...diagnosis(callId, quote), resource: { kind: "Deployment", namespace: "shop", name: "invented" } });
  const { result, transcript } = await run(
    [
      { calls: [{ name: "get_logs", input: { namespace: "shop", pod: "checkout-1", grep: "deployment invented is OOMKilled" } }] },
      { calls: [{ name: "submit_diagnosis", input: blame("t1", "deployment invented is OOMKilled") }] },
      { calls: [{ name: "submit_diagnosis", input: { ...diagnosis("t1", "call_id: t1") } }] },
    ],
    { tools, gate: { check: checkEvidence, enforce: true }, repeatLast: true },
  );
  const submits = transcript.filter((e) => e.type === "submit");
  assert.equal(submits[0]!.accepted, false);
  assert.match((submits[0]!.problems as string[]).join(), /quote is not in result t1/);
  assert.match((submits[0]!.problems as string[]).join(), /Deployment "invented" doesn't appear/);
  assert.equal(submits[1]!.accepted, false);
  assert.match((submits[1]!.problems as string[]).join(), /quote is not in result t1/);
  assert.notEqual(result.outcome, "submitted");
});

test("a variant's name and submit tool reach the transcript and the model", async () => {
  const model = new ScriptedModel("fake", [{ calls: [getPods] }, submitFromLast]);
  const transcript = memoryLog();
  const submit = submitSpec({ strict: false, definitions: false });
  const result = await investigate({
    model,
    tools: passthroughTools(fakeKubectl(), { redact: true }),
    variant: "full-no-tools",
    submit,
    system: "s",
    alert: "a",
    limits: DEFAULT_LIMITS,
    transcript,
    audit: memoryLog(),
  });
  assert.equal(result.outcome, "submitted");
  assert.equal(transcript.events[0]?.variant, "full-no-tools");
  assert.equal(model.requests[0]!.tools.at(-1), submit);
  assert.deepEqual((transcript.events[0]?.tool_specs as unknown[]).at(-1), submit);
});
