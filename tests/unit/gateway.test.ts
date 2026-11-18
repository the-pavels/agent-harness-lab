// The egress gateway: what it refuses, and what it forwards with the key added.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { checkBody, KEY_PATTERN, modelGateway, type GatewayOptions } from "../../sandbox/gateway.ts";

const MODELS = new Set(["claude-opus-5-5"]);
const valid = () => ({
  model: "claude-opus-5-5",
  max_tokens: 16000,
  system: "be careful",
  tools: [{ name: "kubectl", description: "run kubectl", input_schema: { type: "object" } }],
  messages: [
    { role: "user", content: [{ type: "text", text: "alert" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "abc" }, { type: "tool_use", id: "t", name: "kubectl", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "output", is_error: false }] },
  ],
  thinking: { type: "adaptive" },
  output_config: { effort: "medium" },
  cache_control: { type: "ephemeral" },
});
const check = (body: unknown) => checkBody(body, { models: MODELS, maxTokensPerRequest: 32000 });

test("a request like the harness sends passes the checks", () => {
  assert.deepEqual(check(valid()), []);
});

test("requests that could spend more or reach out through the API are refused", () => {
  const cases: [string, (b: Record<string, unknown>) => void, RegExp][] = [
    ["another model", (b) => (b.model = "claude-fable-5-2"), /model "claude-fable-5-2" is not allowed/],
    ["a huge max_tokens", (b) => (b.max_tokens = 128000), /max_tokens must be/],
    ["streaming", (b) => (b.stream = true), /field "stream"/],
    ["fast mode", (b) => (b.speed = "fast"), /field "speed"/],
    ["fallback models", (b) => (b.fallbacks = "default"), /field "fallbacks"/],
    ["MCP servers", (b) => (b.mcp_servers = [{ type: "url", url: "https://x.example" }]), /field "mcp_servers"/],
    ["a web fetch tool", (b) => (b.tools = [{ type: "web_fetch_20260209", name: "web_fetch" }]), /only custom tools/],
    ["an image by URL", (b) => (b.messages = [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://x.example/?d=secret" } }] }]), /content block "image"/],
    [
      "a document inside a tool result",
      (b) => (b.messages = [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "document", source: { type: "url", url: "https://x.example" } }] }] }]),
      /tool_result content must be text/,
    ],
  ];
  for (const [what, edit, expected] of cases) {
    const body = valid() as Record<string, unknown>;
    edit(body);
    assert.match(check(body).join("; "), expected, what);
  }
  assert.deepEqual(check([1, 2]), ["the body must be a JSON object"]);
});

test("the key pattern rejects what docker --env-file would pass through from a sloppy .env", () => {
  assert.ok(KEY_PATTERN.test("sk-ant-api03-abc_DEF-123"));
  for (const bad of ['"sk-ant-api03-abc"', " sk-ant-api03-abc", "sk-ant-api03-abc ", "abc", ""]) assert.ok(!KEY_PATTERN.test(bad), bad);
});

// ---------------------------------------------------------------------------

type Seen = { url: string; headers: IncomingHttpHeaders; body: string };
const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function setup(overrides: Partial<GatewayOptions> = {}, usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 }) {
  const seen: Seen[] = [];
  const upstream = await listen(
    createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ url: req.url ?? "", headers: req.headers, body });
        res.writeHead(200, { "content-type": "application/json", "request-id": "req_1", "set-cookie": "x=1" }).end(JSON.stringify({ stop_reason: "end_turn", usage }));
      });
    }),
  );
  const logs: Record<string, unknown>[] = [];
  const gateway = await listen(
    modelGateway({ apiKey: "sk-ant-real-key", upstream, models: MODELS, betas: new Set(["thinking-binding-controls-2026-08-01"]), maxTokensPerRequest: 32000, tokenCeiling: 1000, log: (e) => logs.push(e), ...overrides }),
  );
  const post = (body: unknown, headers: Record<string, string> = {}, path = "/v1/messages") =>
    fetch(`${gateway}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { seen, logs, gateway, post };
}

test("a valid request is forwarded with the gateway's key, and nothing else the client sent", async () => {
  const { seen, logs, post } = await setup();
  const body = JSON.stringify(valid());
  const res = await post(body, {
    "x-api-key": "client-made-this-up",
    authorization: "Bearer held-by-the-egress-gateway",
    "anthropic-version": "2026-10-21",
    "anthropic-beta": "thinking-binding-controls-2026-08-01",
    "x-stainless-os": "Linux",
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("request-id"), "req_1");
  assert.equal(res.headers.get("set-cookie"), null, "only a few response headers come back");
  const [forwarded] = seen;
  assert.equal(forwarded?.url, "/v1/messages");
  assert.equal(forwarded?.body, body, "the body is forwarded byte for byte");
  assert.equal(forwarded?.headers.authorization, "Bearer sk-ant-real-key");
  assert.equal(forwarded?.headers["anthropic-version"], "2026-10-21");
  assert.equal(forwarded?.headers["anthropic-beta"], "thinking-binding-controls-2026-08-01");
  assert.equal(forwarded?.headers["x-api-key"], undefined);
  assert.equal(forwarded?.headers["x-stainless-os"], undefined);
  assert.equal(logs.at(-1)?.event, "forwarded");
  assert.equal(logs.at(-1)?.output_tokens, 5);
  assert.ok(!JSON.stringify(logs).includes("sk-ant-real-key"), "the key is never logged");
});

test("other paths, methods, betas and bodies are refused before anything is forwarded", async () => {
  const { seen, gateway, post } = await setup();
  assert.equal((await fetch(`${gateway}/v1/messages`)).status, 405);
  assert.equal((await post(valid(), {}, "/v1/models")).status, 404);
  assert.equal((await post(valid(), {}, "/v1/messages?beta=true")).status, 404);
  assert.equal((await post(valid(), {}, "/v1/messages/count_tokens")).status, 404);
  assert.equal((await post(valid(), { "anthropic-beta": "server-side-fallback-2026-07-01" })).status, 400);
  assert.equal((await post("{not json")).status, 400);
  const tooBig = await post({ ...valid(), max_tokens: 64000 });
  assert.equal(tooBig.status, 400);
  assert.match(((await tooBig.json()) as { error: { message: string } }).error.message, /egress gateway: max_tokens/);
  assert.equal(seen.length, 0);
});

test("without a key a valid call is refused as an authentication error, after the other checks", async () => {
  const { seen, post } = await setup({ apiKey: undefined });
  const res = await post(valid());
  assert.equal(res.status, 401);
  assert.match(await res.text(), /ANTHROPIC_API_KEY in \.env/);
  assert.equal((await post({ ...valid(), model: "x" })).status, 400, "so the checks can be probed without a key");
  assert.equal(seen.length, 0);
});

test("past the token ceiling the gateway refuses, and says how to reset it", async () => {
  const { seen, post } = await setup({ tokenCeiling: 1000 }, { input_tokens: 400, cache_creation_input_tokens: 300, cache_read_input_tokens: 200, output_tokens: 150 });
  assert.equal((await post(valid())).status, 200);
  const refused = await post(valid());
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /ceiling of 1000 tokens/);
  assert.equal(seen.length, 1);
});

test("an unreachable model API is a 502, which the harness retries", async () => {
  const { post } = await setup({ upstream: "http://127.0.0.1:9" });
  assert.equal((await post(valid())).status, 502);
});
