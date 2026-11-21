// The model gateway: the sandbox's only route to the model API.
//
// The harness sends Messages API requests here without a key. The gateway
// checks each request against a narrow allow-list, adds the API key and
// forwards it to the upstream. The key never enters the harness container, so
// the bare loop's kubectl passthrough has no way to read it.
//
// Every request is treated as hostile. In the bare loop the model can reach this
// port itself (`kubectl --server http://egress:8080 create --raw ...`), so:
//   - only POST /v1/messages with a JSON body, never streaming
//   - only the allowed models and beta headers, and max_tokens is capped
//   - only plain custom tools, and only text, tool_use, tool_result and thinking
//     content. Server tools, MCP servers and URL sources would make the API
//     fetch something on the sandbox's behalf, which is a way out.
//   - a token ceiling for the gateway's lifetime, on top of the harness's
//     per-run budget, so nothing can spend without bound
// The usage of every forwarded request is logged as one JSON line.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type GatewayOptions = {
  apiKey: string | undefined;
  upstream: string; // for example https://api.anthropic.com, no trailing slash
  models: ReadonlySet<string>;
  betas: ReadonlySet<string>;
  maxTokensPerRequest: number;
  tokenCeiling: number; // input (cached or not) plus output, over the gateway's lifetime
  maxBodyBytes?: number;
  timeoutMs?: number;
  log?: (entry: Record<string, unknown>) => void;
};

/** What an API key looks like. Anything else (quotes, spaces) is a mistake in .env. */
export const KEY_PATTERN = /^sk-ant-[A-Za-z0-9_-]+$/;

// Matched exactly: the SDK sends beta requests to the same path.
const PATHS = new Set(["/v1/messages"]);
const TOP_LEVEL = new Set([
  "model",
  "max_tokens",
  "messages",
  "system",
  "tools",
  "tool_choice",
  "thinking",
  "output_config",
  "cache_control",
  "metadata",
  "stop_sequences",
]);
const CONTENT_BLOCKS = new Set(["text", "tool_use", "tool_result", "thinking", "redacted_thinking"]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const describe = (v: unknown) => (isObject(v) ? JSON.stringify(v.type ?? v.name ?? "untyped").slice(0, 40) : typeof v);
const textBlocks = (v: unknown) => Array.isArray(v) && v.every((b) => isObject(b) && b.type === "text");

/** What is wrong with a request body; empty when it may be forwarded. */
export function checkBody(body: unknown, o: Pick<GatewayOptions, "models" | "maxTokensPerRequest">): string[] {
  if (!isObject(body)) return ["the body must be a JSON object"];
  const problems = new Set<string>();
  for (const key of Object.keys(body)) if (!TOP_LEVEL.has(key)) problems.add(`field "${key}" is not allowed`);
  if (typeof body.model !== "string" || !o.models.has(body.model)) problems.add(`model ${JSON.stringify(body.model)} is not allowed`);
  const max = body.max_tokens;
  if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > o.maxTokensPerRequest) {
    problems.add(`max_tokens must be a whole number from 1 to ${o.maxTokensPerRequest}`);
  }
  if (body.system !== undefined && typeof body.system !== "string" && !textBlocks(body.system)) problems.add("system must be text");
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) problems.add("tools must be an array");
    else
      for (const t of body.tools) {
        if (!isObject(t) || typeof t.name !== "string" || (t.type !== undefined && t.type !== "custom")) problems.add(`only custom tools are allowed, not ${describe(t)}`);
      }
  }
  if (!Array.isArray(body.messages)) problems.add("messages must be an array");
  else
    for (const m of body.messages) {
      if (!isObject(m)) {
        problems.add("each message must be an object");
        continue;
      }
      if (typeof m.content === "string") continue;
      if (!Array.isArray(m.content)) {
        problems.add("message content must be a string or an array of blocks");
        continue;
      }
      for (const b of m.content) {
        if (!isObject(b) || typeof b.type !== "string" || !CONTENT_BLOCKS.has(b.type)) problems.add(`content block ${describe(b)} is not allowed`);
        else if (b.type === "tool_result" && b.content !== undefined && typeof b.content !== "string" && !textBlocks(b.content)) {
          problems.add("tool_result content must be text");
        }
      }
    }
  return [...problems].slice(0, 10);
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendError(res: ServerResponse, status: number, type: string, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ type: "error", error: { type, message: `egress gateway: ${message}` } }));
}

const PASS_BACK = ["content-type", "request-id", "retry-after", "x-should-retry"];

export function modelGateway(o: GatewayOptions): Server {
  const log = o.log ?? ((entry) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry })));
  const maxBody = o.maxBodyBytes ?? 16 * 1024 * 1024;
  let used = 0;

  return createServer(async (req, res) => {
    const deny = (status: number, type: string, reason: string) => {
      log({ event: "denied", status, method: req.method, path: req.url?.slice(0, 100), reason });
      sendError(res, status, type, reason);
    };
    try {
      if (!PATHS.has(req.url ?? "")) return deny(404, "not_found_error", "only /v1/messages is forwarded");
      if (req.method !== "POST") return deny(405, "invalid_request_error", "only POST is forwarded");
      if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return deny(415, "invalid_request_error", "the body must be JSON");
      const betaHeader = req.headers["anthropic-beta"];
      const betas = (Array.isArray(betaHeader) ? betaHeader.join(",") : (betaHeader ?? "")).split(",").map((b) => b.trim()).filter(Boolean);
      const badBeta = betas.find((b) => !o.betas.has(b));
      if (badBeta) return deny(400, "invalid_request_error", `beta "${badBeta.slice(0, 60)}" is not allowed`);
      if (used >= o.tokenCeiling) {
        return deny(403, "permission_error", `the gateway's ceiling of ${o.tokenCeiling} tokens is used up. make sandbox restarts it with a fresh count.`);
      }
      const raw = await readBody(req, maxBody);
      if (!raw) return deny(413, "request_too_large", `the body is over ${maxBody} bytes`);
      let body: unknown;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        return deny(400, "invalid_request_error", "the body is not valid JSON");
      }
      const problems = checkBody(body, o);
      if (problems.length) return deny(400, "invalid_request_error", problems.join("; "));
      // Checked last, so the checks above can be probed without a key.
      if (!o.apiKey) return deny(401, "authentication_error", "no API key is configured. Put ANTHROPIC_API_KEY in .env and run make sandbox.");

      // Outbound headers are built from scratch: nothing the client sent is copied.
      // The key goes as a bearer token, the way the SDK sends it from API version 2026-10-21.
      const version = req.headers["anthropic-version"];
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "anthropic-version": typeof version === "string" && /^\d{4}-\d{2}-\d{2}$/.test(version) ? version : "2026-10-21",
        authorization: `Bearer ${o.apiKey}`,
      };
      if (betas.length) headers["anthropic-beta"] = betas.join(",");
      const started = performance.now();
      const upstream = await fetch(`${o.upstream}${req.url}`, { method: "POST", headers, body: raw, signal: AbortSignal.timeout(o.timeoutMs ?? 600_000) });
      const text = await upstream.text();

      const entry: Record<string, unknown> = { event: "forwarded", status: upstream.status, model: (body as { model: string }).model, request_id: upstream.headers.get("request-id") };
      if (upstream.ok) {
        try {
          const reply = JSON.parse(text) as { stop_reason?: string; usage?: Record<string, number | null> };
          const u = reply.usage ?? {};
          const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
          used += n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens") + n("output_tokens");
          Object.assign(entry, {
            input_tokens: n("input_tokens"),
            cache_write_tokens: n("cache_creation_input_tokens"),
            cache_read_tokens: n("cache_read_input_tokens"),
            output_tokens: n("output_tokens"),
            stop_reason: reply.stop_reason,
          });
        } catch {
          entry.note = "the reply was not JSON";
        }
      }
      log({ ...entry, ms: Math.round(performance.now() - started), tokens_used: used, token_ceiling: o.tokenCeiling });
      const back: Record<string, string> = {};
      for (const h of PASS_BACK) {
        const v = upstream.headers.get(h);
        if (v) back[h] = v;
      }
      res.writeHead(upstream.status, back).end(text);
    } catch (e) {
      const name = (e as Error).name === "TimeoutError" ? "timed out" : "unreachable";
      log({ event: "upstream_error", error: (e as Error).message });
      if (!res.headersSent) sendError(res, 502, "api_error", `the model API is ${name}`);
      else res.destroy();
    }
  });
}
