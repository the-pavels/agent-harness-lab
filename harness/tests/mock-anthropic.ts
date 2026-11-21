// A local stand-in for the Messages API, for testing without an API key.
//
// It answers with a scripted model (harness/fake.ts), in the API's format, and
// rejects what the real API rejects for Claude Opus 5.5, so a harness that
// passes against it has the request shape right:
//   - a wrong API key (proves the gateway added it)
//   - thinking turned off or given a budget, forced tool_choice
//   - a tool_use without a tool_result straight after it
//   - preserved thinking: a later request whose system prompt, tools or earlier
//     messages changed, or whose replay of an earlier reply (thinking block and
//     signature included) isn't byte-identical
//   - block_binding without its beta header
// Unit tests start it in-process; `make verify-model-path` runs it as a
// container the egress gateway forwards to:
//
//   MOCK_SCRIPTS=lab/scenarios/solutions.ts MOCK_SCRIPT=01-service-selector \
//   MOCK_EXPECT_KEY=sk-ant-... node harness/tests/mock-anthropic.ts
//
// MOCK_SCRIPTS is a module of scripts (fake.ts, loadScripts); MOCK_SCRIPT picks
// one of its kubectl-passthrough scripts.
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { loadScripts, pickScript, ScriptedModel, type ScriptStep } from "../fake.ts";
import { ModelApiError, type Message, type ModelRequest } from "../model.ts";

type Json = Record<string, unknown>;
type Block = Json & { type: string };
type ApiMessage = { role: string; content: string | Block[] };

export type Injected = { status: number; body: unknown; headers?: Record<string, string> } | { refusal: { category: string; explanation: string } };

export type MockOptions = {
  steps: ScriptStep[];
  expectKey: string;
  log?: (line: string) => void;
};

export type Mock = {
  server: Server;
  /** Every request as received. */
  requests: { path: string; headers: Record<string, string | string[] | undefined>; body: Json }[];
  /** Why each rejected request was rejected. */
  rejections: string[];
  /** Queues a response for the next request, instead of the script. */
  inject(next: Injected): void;
};

type Conversation = { model: ScriptedModel; system: string; tools: string; messages: string[]; lastReply: string; lastTotal: number; turn: number };

export function mockAnthropic(o: MockOptions): Mock {
  const log = o.log ?? (() => {});
  const requests: Mock["requests"] = [];
  const rejections: string[] = [];
  const queue: Injected[] = [];
  const conversations = new Map<string, Conversation>();
  let ids = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const send = (status: number, body: unknown, headers: Record<string, string> = {}) =>
        res.writeHead(status, { "content-type": "application/json", "request-id": `req_mock_${++ids}`, ...headers }).end(JSON.stringify(body));
      const reject = (status: number, type: string, message: string) => {
        rejections.push(message);
        log(`mock: rejected (${status}) ${message}`);
        send(status, { type: "error", error: { type, message } });
      };

      if (req.method !== "POST" || req.url !== "/v1/messages") return reject(404, "not_found_error", `no route ${req.method} ${req.url}`);
      if (req.headers.authorization !== `Bearer ${o.expectKey}`) return reject(401, "authentication_error", "invalid API key");
      let body: Json;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json;
      } catch {
        return reject(400, "invalid_request_error", "the body is not JSON");
      }
      requests.push({ path: req.url ?? "", headers: req.headers, body });

      const injected = queue.shift();
      if (injected && "status" in injected) return send(injected.status, injected.body, injected.headers);

      const problem = validate(body, String(req.headers["anthropic-beta"] ?? ""));
      if (problem) return reject(400, "invalid_request_error", problem);
      const messages = body.messages as ApiMessage[];
      const key = JSON.stringify(messages[0]);
      const system = JSON.stringify(body.system ?? null);
      const tools = JSON.stringify(body.tools ?? []);
      const serialized = messages.map((m) => JSON.stringify(m));
      let conv = conversations.get(key);
      if (conv) {
        if (system !== conv.system || tools !== conv.tools) return reject(400, "invalid_request_error", "thinking block prefix mismatch: the system prompt or tools changed");
        if (conv.messages.some((m, i) => serialized[i] !== m)) return reject(400, "invalid_request_error", "thinking block prefix mismatch: an earlier message changed");
        if (serialized[conv.messages.length] !== conv.lastReply) {
          return reject(400, "invalid_request_error", "thinking block prefix mismatch: the previous reply (thinking block included) was not replayed unchanged");
        }
      } else {
        conv = { model: new ScriptedModel("mock", o.steps), system, tools, messages: [], lastReply: "", lastTotal: 0, turn: 0 };
        conversations.set(key, conv);
      }
      const current = conv;
      const total = Math.ceil(JSON.stringify(body).length / 4);
      const cacheRead = current.lastTotal;
      const usage = (output: number) => ({ input_tokens: 5, cache_creation_input_tokens: Math.max(0, total - cacheRead - 5), cache_read_input_tokens: cacheRead, output_tokens: output });
      const answer = (content: Block[], stopReason: string, stopDetails: Json | null, output: number) => {
        current.turn++;
        current.messages = serialized;
        current.lastReply = JSON.stringify({ role: "assistant", content });
        current.lastTotal = total;
        send(200, { id: `msg_mock_${ids}`, type: "message", role: "assistant", model: body.model, content, stop_reason: stopReason, stop_sequence: null, stop_details: stopDetails, usage: usage(output) });
      };

      if (injected && "refusal" in injected) {
        log(`mock: turn ${current.turn + 1} refused`);
        return answer([], "refusal", { type: "refusal", ...injected.refusal }, 1);
      }

      current.model
        .complete(toRequest(body))
        .then((reply) => {
          const content: Block[] = [{ type: "thinking", thinking: `Mock reasoning for turn ${current.turn + 1}.`, signature: randomBytes(24).toString("base64") }];
          if (reply.text) content.push({ type: "text", text: reply.text, citations: null });
          for (const c of reply.toolCalls) content.push({ type: "tool_use", id: `toolu_mock_${c.id}`, name: c.name, input: c.input });
          log(`mock: turn ${current.turn + 1} ok, ${reply.toolCalls.map((c) => c.name).join(", ") || "no tool call"}`);
          answer(content, reply.stopReason, null, reply.usage.outputTokens);
        })
        .catch((e: unknown) => {
          if (e instanceof ModelApiError) return send(e.retryable ? 529 : 400, { type: "error", error: { type: e.retryable ? "overloaded_error" : "invalid_request_error", message: e.message } });
          reject(500, "api_error", (e as Error).message);
        });
    });
  });
  return { server, requests, rejections, inject: (next) => void queue.push(next) };
}

/** What the real API would reject in this request, or null. */
function validate(body: Json, betas: string): string | null {
  if (typeof body.model !== "string") return "model: Field required";
  if (typeof body.max_tokens !== "number") return "max_tokens: Field required";
  const thinking = body.thinking as Json | undefined;
  if (thinking && thinking.type !== "adaptive") return `"thinking.type.${String(thinking.type)}" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.`;
  if (thinking?.block_binding !== undefined && !betas.split(",").includes("thinking-binding-controls-2026-08-01")) return "thinking.block_binding: requires the thinking-binding-controls-2026-08-01 beta";
  for (const t of (body.tools as Json[] | undefined) ?? []) {
    if (t.strict !== true) continue;
    const problem = strictSchemaProblem(t.input_schema, `tools.${String(t.name)}.input_schema`);
    if (problem) return problem;
  }
  const choice = (body.tool_choice as Json | undefined)?.type;
  if (choice === "any" || choice === "tool") return 'tool_choice: type "tool" and "any" are not supported for this model.';
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return "messages: at least one message is required";
  if ((messages[0] as ApiMessage).role !== "user") return "messages: the first message must use the user role";
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as ApiMessage;
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    const uses = m.content.filter((b) => b.type === "tool_use").map((b) => b.id as string);
    if (!uses.length) continue;
    const next = messages[i + 1] as ApiMessage | undefined;
    if (!next) return "messages: the last message can't be an assistant tool_use";
    const blocks = typeof next.content === "string" ? [] : next.content;
    const leading = blocks.slice(0, uses.length);
    if (next.role !== "user" || uses.some((id, k) => leading[k]?.type !== "tool_result" || leading[k]?.tool_use_id !== id)) {
      return `messages.${i + 1}: tool_use ids were found without tool_result blocks immediately after: ${uses.join(", ")}`;
    }
  }
  return null;
}

/** What structured outputs refuse in a strict tool's schema. */
function strictSchemaProblem(v: unknown, at: string): string | null {
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) {
      const p = strictSchemaProblem(x, `${at}.${i}`);
      if (p) return p;
    }
    return null;
  }
  if (v === null || typeof v !== "object") return null;
  const o = v as Json;
  for (const k of ["minLength", "maxLength", "minimum", "maximum", "multipleOf"]) if (k in o) return `${at}: "${k}" is not supported in strict tool schemas`;
  if (o.type === "object" && o.additionalProperties !== false) return `${at}: strict tool schemas need "additionalProperties": false on every object`;
  for (const [k, x] of Object.entries(o)) {
    const p = strictSchemaProblem(x, `${at}.${k}`);
    if (p) return p;
  }
  return null;
}

/** The API request as the scripted model's request. */
function toRequest(body: Json): ModelRequest {
  const history: Message[] = [];
  for (const m of body.messages as ApiMessage[]) {
    const blocks: Block[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    if (m.role === "assistant") {
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text as string).join("\n");
      const toolCalls = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id as string, name: b.name as string, input: b.input }));
      history.push({ role: "assistant", text, toolCalls });
      continue;
    }
    if (m.role !== "user") continue;
    const results = blocks.filter((b) => b.type === "tool_result");
    if (results.length) history.push({ role: "tool", results: results.map((b) => ({ callId: b.tool_use_id as string, content: String(b.content ?? ""), isError: b.is_error === true })) });
    for (const b of blocks) if (b.type === "text") history.push({ role: "user", content: b.text as string });
  }
  const tools = (body.tools as Json[] | undefined) ?? [];
  return {
    system: typeof body.system === "string" ? body.system : "",
    messages: history,
    tools: tools.map((t) => ({ name: t.name as string, description: String(t.description ?? ""), inputSchema: t.input_schema as Json })),
  };
}

if (import.meta.main) {
  const name = process.env.MOCK_SCRIPT ?? "";
  const expectKey = process.env.MOCK_EXPECT_KEY ?? "";
  const library = process.env.MOCK_SCRIPTS ? await loadScripts(process.env.MOCK_SCRIPTS) : null;
  const steps = library ? pickScript(library, "passthrough", name) : undefined;
  if (!library || !steps || !expectKey) {
    const known = library ? ` (one of ${Object.keys(library.passthrough).join(", ")})` : "";
    console.error(`mock: set MOCK_SCRIPTS, MOCK_SCRIPT${known} and MOCK_EXPECT_KEY`);
    process.exit(2);
  }
  const port = Number(process.env.PORT ?? 8080);
  mockAnthropic({ steps, expectKey, log: (line) => console.log(line) }).server.listen(port, () => console.log(`mock: Messages API stand-in on :${port}, script ${name}`));
  process.on("SIGTERM", () => process.exit(0));
}
