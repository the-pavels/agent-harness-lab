// The agent loop. The same loop runs every variant; what differs is the tool
// set and the extra checks on submit.
import { Budget, type Limits } from "./budget.ts";
import { checkDiagnosis, harnessInconclusive, type Diagnosis } from "./diagnosis.ts";
import { ModelApiError, type Message, type Model, type ModelReply, type ModelRequest, type ToolResult, type ToolSpec } from "./model.ts";
import { alertMessage } from "./prompt.ts";
import { SUBMIT_DIAGNOSIS, SUBMIT_SPEC, type ToolSet } from "./tools.ts";
import type { EventLog } from "./transcript.ts";

export type Outcome =
  | "submitted" // the model's diagnosis passed every check
  | "budget_exhausted" // out of budget; the harness wrote an inconclusive diagnosis
  | "submit_retries_exhausted" // every submit attempt was rejected
  | "model_refused" // the provider's safety classifier declined to continue
  | "model_error"; // the model API kept failing: infrastructure, not a wrong answer

/**
 * What the evidence gate may check quotes against: the results of tool calls
 * that actually ran a command, by call_id, as the model received them minus the
 * "call_id: tN" line. Denials, invalid calls and the harness's own messages are
 * left out, since some of them echo the model's input. `ok` is false when the
 * command failed.
 */
export type Evidence = ReadonlyMap<string, { text: string; ok: boolean }>;

/** Extra checks on a schema-valid diagnosis: the evidence gate (gate.ts). */
export type Verifier = (diagnosis: Diagnosis, evidence: Evidence) => string[];

export type RunOptions = {
  model: Model;
  tools: ToolSet;
  // The variant's name for the transcript (variants.ts); defaults to the tool set's.
  variant?: string;
  // The submit_diagnosis tool the model sees; defaults to SUBMIT_SPEC.
  submit?: ToolSpec;
  system: string;
  alert: string;
  limits: Limits;
  transcript: EventLog;
  audit: EventLog;
  // Enforced where the variant says so (variants.ts). Elsewhere it runs in shadow mode: it
  // only records what it would have rejected, so the two can be compared.
  gate?: { check: Verifier; enforce: boolean };
  retry?: { attempts: number; baseDelayMs: number };
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type RunStats = {
  modelTurns: number;
  toolCalls: number;
  deniedCalls: number;
  invalidCalls: number;
  submitAttempts: number;
  rejectedSubmits: number;
  gateRejections: number; // submits the enforced gate sent back
  gateWouldReject: number; // accepted submits the gate in shadow mode would have sent back
  truncatedResults: number; // tool results cut to fit a cap
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  wallMs: number;
  endedByBudget: boolean;
};

export type RunResult = { outcome: Outcome; diagnosis: Diagnosis; stats: RunStats };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function investigate(o: RunOptions): Promise<RunResult> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? defaultSleep;
  const retry = o.retry ?? { attempts: 3, baseDelayMs: 2000 };
  const budget = new Budget(o.limits, now);
  const messages: Message[] = [{ role: "user", content: alertMessage(o.alert) }];
  const evidence = new Map<string, { text: string; ok: boolean }>(); // see Evidence
  const checked: string[] = [];
  const counts = { denied: 0, invalid: 0, submits: 0, rejected: 0, gateRejected: 0, gateShadow: 0, truncated: 0 };
  let callSeq = 0;
  let finalTurn = false;
  // The same system prompt and tools on every turn, and messages are only ever
  // appended: models with preserved thinking reject a replayed thinking block
  // whose conversation prefix changed, and the prompt cache needs it too.
  const tools = [...o.tools.specs, o.submit ?? SUBMIT_SPEC];

  o.transcript.write({
    type: "run_start",
    variant: o.variant ?? o.tools.variant,
    model: o.model.name,
    ...(o.model.settings ? { model_settings: o.model.settings } : {}),
    limits: o.limits,
    system: o.system,
    alert: o.alert,
    tools: tools.map((t) => t.name),
    // Exactly what the model is offered, so a run shows which variant's tools it had.
    tool_specs: tools,
  });

  const finish = (outcome: Outcome, diagnosis: Diagnosis): RunResult => {
    const stats: RunStats = {
      modelTurns: budget.modelTurns,
      toolCalls: budget.toolCalls,
      deniedCalls: counts.denied,
      invalidCalls: counts.invalid,
      submitAttempts: counts.submits,
      rejectedSubmits: counts.rejected,
      gateRejections: counts.gateRejected,
      gateWouldReject: counts.gateShadow,
      truncatedResults: counts.truncated,
      inputTokens: budget.inputTokens,
      outputTokens: budget.outputTokens,
      cacheReadTokens: budget.cacheReadTokens,
      cacheWriteTokens: budget.cacheWriteTokens,
      wallMs: budget.elapsedMs(),
      endedByBudget: outcome === "budget_exhausted",
    };
    o.transcript.write({ type: "run_end", outcome, diagnosis, stats });
    return { outcome, diagnosis, stats };
  };

  while (true) {
    const over = budget.exhausted();
    if (over && !finalTurn) {
      // The last turn is reserved for the answer. The tool list stays the same
      // (changing it would break the conversation prefix); any other call is refused.
      finalTurn = true;
      const text =
        `The budget is used up (${over}). Call submit_diagnosis now. If what you have seen ` +
        `does not support a diagnosis, submit status "inconclusive" and list what you checked.`;
      messages.push({ role: "user", content: text });
      o.transcript.write({ type: "nudge", reason: "budget", text });
    }

    const request: ModelRequest = { system: o.system, messages, tools };
    let reply: ModelReply;
    try {
      reply = await completeWithRetry(o.model, request, retry, sleep, o.transcript);
    } catch (e) {
      return finish("model_error", harnessInconclusive(`the model API failed: ${(e as Error).message}`, checked));
    }
    budget.addTurn(reply.usage);
    messages.push({ role: "assistant", text: reply.text, toolCalls: reply.toolCalls, ...(reply.raw === undefined ? {} : { raw: reply.raw }) });

    if (reply.stopReason === "refusal") {
      const why = [reply.refusal?.category, reply.refusal?.explanation].filter(Boolean).join(": ") || "no reason given";
      return finish("model_refused", harnessInconclusive(`the model declined to continue (${why})`, checked));
    }

    if (reply.toolCalls.length === 0) {
      if (finalTurn) return finish("budget_exhausted", harnessInconclusive(over ?? "out of budget", checked));
      const text = "Call a tool, or finish with submit_diagnosis.";
      messages.push({ role: "user", content: text });
      o.transcript.write({ type: "nudge", reason: "no_tool_call", text });
      continue;
    }

    // Every tool call gets a result, even the ones that are refused.
    const toolResults: ToolResult[] = [];
    for (const call of reply.toolCalls) {
      const id = `t${++callSeq}`;
      const respond = (content: string, isError: boolean) => {
        const text = `call_id: ${id}\n${content}`;
        toolResults.push({ callId: call.id, content: text, isError });
        return text;
      };

      if (reply.stopReason === "max_tokens") {
        // The reply was cut off at the output limit, so this call's input may be incomplete.
        // A cut-off submit_diagnosis doesn't use up a submit attempt either.
        const content = "Not run: your reply hit the output limit, so this call may be cut off. Make the call again.";
        counts.invalid++;
        o.transcript.write({ type: "tool_call", call_id: id, name: call.name, input: call.input, decision: "truncated", content: respond(content, true) });
        continue;
      }

      if (call.name === SUBMIT_DIAGNOSIS) {
        counts.submits++;
        const check = checkDiagnosis(call.input);
        const gateProblems = check.ok && o.gate ? o.gate.check(check.diagnosis, evidence) : [];
        const problems = check.ok ? (o.gate?.enforce ? gateProblems : []) : check.problems;
        o.transcript.write({ type: "submit", call_id: id, attempt: counts.submits, accepted: problems.length === 0, problems, input: call.input });
        if (check.ok && problems.length === 0) {
          if (gateProblems.length) {
            counts.gateShadow++;
            o.transcript.write({ type: "gate_shadow", call_id: id, would_reject: gateProblems });
          }
          return finish("submitted", check.diagnosis);
        }
        counts.rejected++;
        if (gateProblems.length) counts.gateRejected++;
        if (counts.submits >= o.limits.maxSubmitAttempts) {
          return finish("submit_retries_exhausted", harnessInconclusive(`all ${counts.submits} submitted diagnoses were rejected`, checked));
        }
        const left = o.limits.maxSubmitAttempts - counts.submits;
        respond(`The diagnosis was rejected:\n${problems.map((p) => `- ${p}`).join("\n")}\nFix these and call submit_diagnosis again (${left} attempt${left === 1 ? "" : "s"} left).`, true);
        continue;
      }

      if (finalTurn || !budget.canCallTool()) {
        const why = budget.canCallTool() && over ? `the budget is used up (${over})` : `all ${o.limits.maxToolCalls} tool calls are used`;
        const content = `Not run: ${why}. Call submit_diagnosis.`;
        o.transcript.write({ type: "tool_call", call_id: id, name: call.name, input: call.input, decision: "budget", content: respond(content, true) });
        continue;
      }

      budget.toolCalls++;
      const out = await o.tools.run(call.name, call.input);
      if (out.decision === "denied") counts.denied++;
      if (out.decision === "invalid") counts.invalid++;
      if (out.truncated) counts.truncated++;
      if (out.checked) checked.push(out.checked);
      const sent = respond(out.content, out.isError);
      if (out.exec) {
        evidence.set(id, { text: out.content, ok: !out.isError });
        o.audit.write({ call_id: id, argv: out.exec.argv.slice(1), exit_code: out.exec.exitCode, ms: out.exec.ms, timed_out: out.exec.timedOut });
      }
      o.transcript.write({
        type: "tool_call",
        call_id: id,
        name: call.name,
        input: call.input,
        decision: out.decision,
        ...(out.reason ? { reason: out.reason } : {}),
        is_error: out.isError,
        raw_chars: out.rawChars,
        sent_chars: sent.length,
        truncated: out.truncated,
        ms: out.exec?.ms ?? 0,
        content: sent,
      });
    }
    messages.push({ role: "tool", results: toolResults });

    if (finalTurn) return finish("budget_exhausted", harnessInconclusive(over ?? "out of budget", checked));
  }
}

async function completeWithRetry(
  model: Model,
  request: ModelRequest,
  retry: { attempts: number; baseDelayMs: number },
  sleep: (ms: number) => Promise<void>,
  transcript: EventLog,
): Promise<ModelReply> {
  for (let attempt = 1; ; attempt++) {
    const started = performance.now();
    try {
      const reply = await model.complete(request);
      transcript.write({
        type: "model_reply",
        ...(reply.reasoning ? { reasoning: reply.reasoning } : {}),
        text: reply.text,
        tool_calls: reply.toolCalls,
        usage: reply.usage,
        stop_reason: reply.stopReason,
        ...(reply.refusal ? { refusal: reply.refusal } : {}),
        latency_ms: Math.round(performance.now() - started),
      });
      return reply;
    } catch (e) {
      // Adapters wrap API and network failures in ModelApiError; anything else is a bug, not worth retrying.
      const retryable = e instanceof ModelApiError && e.retryable;
      const message = (e as Error).message;
      transcript.write({ type: "model_error", attempt, retryable, error: message });
      if (!retryable || attempt >= retry.attempts) throw e;
      // Back off, or wait as long as the API asked (capped, so one header can't stall a run).
      const asked = Math.min((e as ModelApiError).retryAfterMs ?? 0, 60_000);
      await sleep(Math.max(asked, retry.baseDelayMs * 2 ** (attempt - 1)));
    }
  }
}
