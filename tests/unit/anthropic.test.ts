// The Anthropic adapter, against the local Messages API stand-in
// (tests/mock-anthropic.ts), with and without the egress gateway in between.
// No API key and no network.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { AnthropicModel, buildParams, readReply, toMessages } from "../../harness/anthropic.ts";
import { DEFAULT_LIMITS } from "../../harness/budget.ts";
import { lastToolResult, type ScriptStep } from "../../harness/fake.ts";
import type { Kubectl } from "../../harness/kubectl.ts";
import { investigate } from "../../harness/loop.ts";
import { ModelApiError, type Message, type ModelRequest } from "../../harness/model.ts";
import { SUBMIT_SPEC, passthroughTools } from "../../harness/tools.ts";
import { memoryLog } from "../../harness/transcript.ts";
import { modelGateway } from "../../sandbox/gateway.ts";
import { mockAnthropic, type Mock } from "../mock-anthropic.ts";

const PLACEHOLDER = "held-by-the-egress-gateway";
const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// A three-turn kubectl investigation of a bad image tag, against the stub
// kubectl below: enough turns to check that thinking and the prefix are replayed.
const SCRIPT: ScriptStep[] = [
  { text: "Looking at the pods first.", calls: [{ name: "kubectl", input: { command: "get pods -n shop" } }] },
  { text: "Describing the checkout pods.", calls: [{ name: "kubectl", input: { command: "describe pods -n shop -l app=checkout" } }] },
  (request) => {
    const last = lastToolResult(request);
    const imageLine = last?.content.split("\n").find((l) => /^\s*Image:\s+\S*checkout/.test(l));
    const image = imageLine?.trim().replace(/^Image:\s+/, "") ?? "unknown";
    return {
      calls: [
        {
          name: "submit_diagnosis",
          input: {
            status: "diagnosed",
            category: "image_pull",
            resource: { kind: "Deployment", namespace: "shop", name: "checkout" },
            summary: `checkout pods cannot start because image ${image} cannot be pulled.`,
            evidence: imageLine && last ? [{ call_id: last.callId, quote: imageLine.trim() }] : [],
            suggested_next_step: "Point the checkout Deployment at an image tag that exists.",
            checked: ["pods in shop", "describe of the checkout pods"],
          },
        },
      ],
    };
  },
];

async function direct(steps = SCRIPT): Promise<{ mock: Mock; model: AnthropicModel }> {
  const mock = mockAnthropic({ steps, expectKey: PLACEHOLDER });
  const url = await listen(mock.server);
  return { mock, model: new AnthropicModel({ model: "claude-opus-5-5", baseURL: url, effort: "medium" }) };
}

const DESCRIBE = "Name:  checkout-6c9-abc\nContainers:\n  checkout:\n    Image:          shop.test/checkout:1.1\n    State:          Waiting\n      Reason:       ImagePullBackOff";
const kubectl: Kubectl = {
  async run(args) {
    const stdout = args[0] === "describe" ? DESCRIBE : "NAME              READY   STATUS             RESTARTS   AGE\ncheckout-6c9-abc  0/1     ImagePullBackOff   0          40s";
    return { argv: ["kubectl", ...args], exitCode: 0, stdout, stderr: "", ms: 1, timedOut: false, outputCapped: false };
  },
};

test("a whole investigation runs through the gateway: key added, thinking replayed unchanged, prefix kept", async () => {
  const mock = mockAnthropic({ steps: SCRIPT, expectKey: "sk-ant-test-key" });
  const upstream = await listen(mock.server);
  const gateway = await listen(
    modelGateway({ apiKey: "sk-ant-test-key", upstream, models: new Set(["claude-opus-5-5"]), betas: new Set(["thinking-binding-controls-2026-08-01"]), maxTokensPerRequest: 32000, tokenCeiling: 1e9, log: () => {} }),
  );
  const transcript = memoryLog();
  const result = await investigate({
    model: new AnthropicModel({ model: "claude-opus-5-5", baseURL: gateway, effort: "medium" }),
    tools: passthroughTools(kubectl),
    system: "You investigate incidents.",
    alert: "checkout in namespace shop has 0/3 ready pods",
    limits: DEFAULT_LIMITS,
    transcript,
    audit: memoryLog(),
  });
  assert.deepEqual(mock.rejections, []);
  assert.equal(result.outcome, "submitted");
  assert.match(result.diagnosis.summary, /shop\.test\/checkout:1\.1/);
  assert.equal(mock.requests.length, 3);
  for (const r of mock.requests) {
    assert.equal(r.path, "/v1/messages");
    assert.equal(r.headers.authorization, "Bearer sk-ant-test-key", "the gateway's key replaced the placeholder");
    assert.equal(r.headers["anthropic-beta"], "thinking-binding-controls-2026-08-01");
    assert.equal(r.body.tool_choice, undefined);
  }
  assert.ok(result.stats.cacheReadTokens > 0, "cache reads are counted");
  assert.ok(result.stats.inputTokens > result.stats.cacheReadTokens, "input tokens include cached ones");
  const start = transcript.events.find((e) => e.type === "run_start");
  assert.deepEqual((start?.model_settings as { effort: string }).effort, "medium");
  assert.match(String(transcript.events.find((e) => e.type === "model_reply")?.reasoning), /Mock reasoning/);
});

test("the request has the settings Opus 5.5 needs", () => {
  const params = buildParams({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [SUBMIT_SPEC] }, {
    model: "claude-opus-5-5",
    baseURL: "x",
    effort: "high",
    maxTokens: 16000,
    timeoutMs: 1,
  });
  assert.deepEqual(params.thinking, { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "error" } });
  assert.deepEqual(params.output_config, { effort: "high" });
  assert.deepEqual(params.cache_control, { type: "ephemeral" });
  assert.equal(params.tool_choice, undefined, "forced tool choice is rejected on this model");
  assert.equal(params.tools?.[0] && "input_schema" in params.tools[0] && params.tools[0].input_schema.type, "object");
  assert.equal(params.tools?.[0] && "strict" in params.tools[0] && params.tools[0].strict, true, "submit_diagnosis is strict");
  assert.doesNotMatch(JSON.stringify(params.tools), /minLength/, "strict schemas take no length limits");
});

test("the stand-in refuses a strict tool schema the API would refuse", async () => {
  const { mock, model } = await direct();
  const bad = { ...SUBMIT_SPEC, inputSchema: { type: "object", properties: { s: { type: "string", minLength: 1 } }, required: ["s"], additionalProperties: false } };
  await assert.rejects(model.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [bad] }), /minLength/);
  assert.equal(mock.rejections.length, 1);
});

test("history converts the same way every time; tool results and a nudge share one user message", () => {
  const raw = [{ type: "thinking", thinking: "", signature: "sig==" }, { type: "tool_use", id: "toolu_1", name: "kubectl", input: { command: "get pods" } }];
  const history: Message[] = [
    { role: "user", content: "alert" },
    { role: "assistant", text: "", toolCalls: [{ id: "toolu_1", name: "kubectl", input: { command: "get pods" } }], raw },
    { role: "tool", results: [{ callId: "toolu_1", content: "call_id: t1\nout", isError: false }] },
    { role: "user", content: "The budget is used up." },
  ];
  const once = toMessages(history);
  assert.equal(JSON.stringify(once), JSON.stringify(toMessages(history)));
  assert.equal(once.length, 3);
  assert.equal(once[1]?.content, raw, "the provider's content is replayed as is");
  assert.deepEqual(once[2], {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "toolu_1", content: "call_id: t1\nout", is_error: false },
      { type: "text", text: "The budget is used up." },
    ],
  });
});

test("usage counts the whole prompt, and the cache split is kept", () => {
  const reply = readReply({
    id: "m",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [{ type: "thinking", thinking: "Checked the pods.", signature: "s" }, { type: "text", text: "done", citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 40 },
  } as never);
  assert.deepEqual(reply.usage, { inputTokens: 3210, outputTokens: 40, cacheReadTokens: 3000, cacheWriteTokens: 200 });
  assert.equal(reply.reasoning, "Checked the pods.");
  assert.equal(reply.text, "done");
});

test("the stand-in catches a replay that changed a thinking block", async () => {
  const { model } = await direct();
  const first: ModelRequest = { system: "s", messages: [{ role: "user", content: "alert" }], tools: [SUBMIT_SPEC] };
  const reply = await model.complete(first);
  const tampered = (reply.raw as { type: string; signature?: string }[]).map((b) => (b.type === "thinking" ? { ...b, signature: "changed" } : b));
  const second: ModelRequest = {
    ...first,
    messages: [
      ...first.messages,
      { role: "assistant", text: reply.text, toolCalls: reply.toolCalls, raw: tampered },
      { role: "tool", results: reply.toolCalls.map((c) => ({ callId: c.id, content: "x", isError: false })) },
    ],
  };
  await assert.rejects(model.complete(second), (e: unknown) => e instanceof ModelApiError && !e.retryable && /not replayed unchanged/.test(e.message));
});

test("API errors map to retryable or not, with retry-after", async () => {
  const { mock, model } = await direct();
  const request: ModelRequest = { system: "s", messages: [{ role: "user", content: "alert" }], tools: [SUBMIT_SPEC] };
  const failure = async () => {
    try {
      await model.complete(request);
    } catch (e) {
      return e as ModelApiError;
    }
    throw new Error("expected a failure");
  };
  mock.inject({ status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "slow down" } }, headers: { "retry-after": "7" } });
  let e = await failure();
  assert.equal(e.retryable, true);
  assert.equal(e.retryAfterMs, 7000);
  assert.match(e.message, /model API 429: .*slow down.*request req_mock_/);

  mock.inject({ status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "cap", details: { error_code: "enforced_spend_limit_reached" } } } });
  e = await failure();
  assert.equal(e.retryable, false, "a spend cap won't lift on retry");

  mock.inject({ status: 529, body: { type: "error", error: { type: "overloaded_error", message: "overloaded" } } });
  assert.equal((await failure()).retryable, true);

  mock.inject({ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "bad" } } });
  assert.equal((await failure()).retryable, false);

  const unreachable = new AnthropicModel({ model: "claude-opus-5-5", baseURL: "http://127.0.0.1:9", effort: "medium" });
  await assert.rejects(unreachable.complete(request), (err: unknown) => err instanceof ModelApiError && err.retryable && /could not reach/.test(err.message));
});

test("a refusal comes back as a reply with stop reason refusal and its category", async () => {
  const { mock, model } = await direct();
  mock.inject({ refusal: { category: "cyber", explanation: "declined" } });
  const reply = await model.complete({ system: "s", messages: [{ role: "user", content: "alert" }], tools: [SUBMIT_SPEC] });
  assert.equal(reply.stopReason, "refusal");
  assert.deepEqual(reply.refusal, { category: "cyber", explanation: "declined" });
  assert.deepEqual(reply.toolCalls, []);
});
