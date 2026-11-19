// The Anthropic Messages API behind the Model interface.
//
// Requests go to the egress gateway, never straight to api.anthropic.com, and
// carry no API key: the gateway adds it (sandbox/gateway.ts). The SDK is given
// a placeholder key and an explicit base URL, so it never looks for credentials
// of its own.
//
// What Claude Opus 5.5 needs from a harness:
//   - Thinking is always on; effort is the control, and it's set explicitly.
//   - Thinking blocks are replayed unchanged, and only in a conversation whose
//     earlier turns are byte-identical (preserved thinking). The loop keeps the
//     history append-only; this file converts it the same way every time, and
//     prefix_mismatch_behavior "error" makes any slip fail loudly instead of
//     silently dropping reasoning.
//   - tool_choice can't force a call, so the default "auto" is used and the
//     loop nudges a reply that has no tool call.
//   - A refusal arrives as HTTP 200 with stop_reason "refusal".
import Anthropic from "@anthropic-ai/sdk";
import { ModelApiError, type Message, type Model, type ModelReply, type ModelRequest } from "./model.ts";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type BlockParam = Anthropic.Beta.BetaContentBlockParam;
type Params = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export type AnthropicOptions = {
  model: string; // for example claude-opus-5-5
  baseURL: string; // the egress gateway, for example http://egress:8080
  effort: Effort;
  maxTokens?: number; // per reply, thinking included
  timeoutMs?: number; // per request
};

// Makes the preserved-thinking prefix check explicit, so a run behaves the same
// whatever the account's default is.
const BETAS: Anthropic.Beta.AnthropicBeta[] = ["thinking-binding-controls-2026-08-01"];

export class AnthropicModel implements Model {
  readonly name: string;
  readonly settings: Record<string, unknown>;
  private readonly client: Anthropic;
  private readonly options: Required<AnthropicOptions>;

  constructor(options: AnthropicOptions) {
    this.options = { maxTokens: 16_000, timeoutMs: 180_000, ...options };
    this.name = `anthropic:${options.model}`;
    this.settings = { effort: this.options.effort, max_tokens: this.options.maxTokens, thinking: "adaptive, summarized", prompt_cache: "automatic" };
    this.client = new Anthropic({
      apiKey: "held-by-the-egress-gateway",
      authToken: null,
      baseURL: this.options.baseURL,
      maxRetries: 0, // the loop retries, with backoff, and logs every attempt
      timeout: this.options.timeoutMs,
    });
  }

  async complete(request: ModelRequest): Promise<ModelReply> {
    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await this.client.beta.messages.create(buildParams(request, this.options));
    } catch (e) {
      throw toModelApiError(e);
    }
    return readReply(response);
  }
}

export function buildParams(request: ModelRequest, o: Required<AnthropicOptions>): Params {
  return {
    model: o.model,
    max_tokens: o.maxTokens,
    betas: BETAS,
    system: request.system,
    tools: request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
      ...(t.strict ? { strict: true } : {}),
    })),
    messages: toMessages(request.messages),
    thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "error" } },
    output_config: { effort: o.effort },
    // Caches the conversation up to the latest message; each turn reads the
    // previous turn's prefix from the cache.
    cache_control: { type: "ephemeral" },
  };
}

/**
 * The loop's history in Messages API form. Deterministic: the same history
 * always gives the same bytes, which preserved thinking and the cache rely on.
 * Tool results and a nudge that follows them become one user message.
 */
export function toMessages(history: readonly Message[]): MessageParam[] {
  const out: MessageParam[] = [];
  const pushUser = (blocks: BlockParam[]) => {
    const last = out.at(-1);
    if (last?.role === "user" && Array.isArray(last.content)) last.content.push(...blocks);
    else out.push({ role: "user", content: blocks });
  };
  for (const m of history) {
    if (m.role === "user") pushUser([{ type: "text", text: m.content }]);
    else if (m.role === "tool") pushUser(m.results.map((r) => ({ type: "tool_result", tool_use_id: r.callId, content: r.content, is_error: r.isError })));
    else if (Array.isArray(m.raw)) out.push({ role: "assistant", content: m.raw as BlockParam[] });
    else {
      // A turn from another source (a test, a scripted model): rebuild it.
      const blocks: BlockParam[] = [];
      if (m.text) blocks.push({ type: "text", text: m.text });
      for (const c of m.toolCalls) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
      out.push({ role: "assistant", content: blocks });
    }
  }
  return out;
}

export function readReply(response: Anthropic.Beta.BetaMessage): ModelReply {
  const text: string[] = [];
  const reasoning: string[] = [];
  const toolCalls: ModelReply["toolCalls"] = [];
  for (const block of response.content) {
    if (block.type === "text") text.push(block.text);
    else if (block.type === "thinking" && block.thinking) reasoning.push(block.thinking);
    else if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, input: block.input });
  }
  const u = response.usage;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  const stopReason = response.stop_reason ?? "unknown";
  return {
    text: text.join("\n"),
    toolCalls,
    usage: { inputTokens: u.input_tokens + cacheRead + cacheWrite, outputTokens: u.output_tokens, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite },
    stopReason,
    ...(reasoning.length ? { reasoning: reasoning.join("\n\n") } : {}),
    ...(stopReason === "refusal" ? { refusal: { category: response.stop_details?.category ?? null, explanation: response.stop_details?.explanation ?? null } } : {}),
    raw: response.content,
  };
}

/** SDK errors as ModelApiError, marked retryable or not. Anything else is a bug and passes through. */
export function toModelApiError(e: unknown): unknown {
  // APIConnectionError (timeouts included) is a subclass of APIError in this SDK, so it goes first.
  if (e instanceof Anthropic.APIConnectionError) return new ModelApiError(`could not reach the model API: ${e.message}`, true);
  if (!(e instanceof Anthropic.APIError)) return e;
  const where = e.requestID ? ` (request ${e.requestID})` : "";
  const message = `model API ${e.status ?? "error"}: ${e.message}${where}`;
  if (e instanceof Anthropic.RateLimitError) {
    // A monthly spend cap also answers 429, but retrying can't help.
    if (errorCode(e.error) === "enforced_spend_limit_reached") return new ModelApiError(`${message}. The spend limit is reached.`, false);
    return new ModelApiError(message, true, retryAfterMs(e.headers));
  }
  if (e instanceof Anthropic.InternalServerError) return new ModelApiError(message, true, retryAfterMs(e.headers)); // 500, 529 overloaded
  return new ModelApiError(message, e.status === 408 || e.status === 409); // other 4xx: the request itself is wrong
}

function errorCode(body: unknown): unknown {
  const error = (body as { error?: { details?: { error_code?: unknown } } } | undefined)?.error;
  return error?.details?.error_code;
}

function retryAfterMs(headers: Headers | undefined): number | undefined {
  const value = headers?.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}
