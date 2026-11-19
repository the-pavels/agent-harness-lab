// The model behind a small interface, so the loop never depends on one
// provider. Implementations: the scripted fake (fake.ts) and the Anthropic
// Messages API (anthropic.ts).

/** A tool call as the model sent it. `id` is the provider's id, not the harness's t1, t2... */
export type ToolCall = { id: string; name: string; input: unknown };

export type ToolResult = { callId: string; content: string; isError: boolean };

export type Message =
  | { role: "user"; content: string }
  // `raw` is the provider's own content for this turn (thinking blocks and their
  // signatures included). The adapter that produced it replays it unchanged.
  | { role: "assistant"; text: string; toolCalls: ToolCall[]; raw?: unknown }
  | { role: "tool"; results: ToolResult[] };

/** strict: the API makes the model's input match inputSchema (structured outputs). */
export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown>; strict?: boolean };

/**
 * Tokens for one turn. inputTokens is the whole prompt, cached or not; the
 * cache fields say how much of it was read from or written to the prompt cache.
 */
export type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };

export type ModelRequest = {
  system: string;
  messages: readonly Message[];
  tools: readonly ToolSpec[];
};

export type ModelReply = {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  /** end_turn, tool_use, max_tokens (cut off at the output limit), refusal, ... */
  stopReason: string;
  /** Readable reasoning summaries, for the transcript only. */
  reasoning?: string;
  /** Set when stopReason is "refusal": the provider's safety classifier declined. */
  refusal?: { category: string | null; explanation: string | null };
  raw?: unknown;
};

export interface Model {
  readonly name: string;
  /** Request settings worth recording with the results (effort, max_tokens, ...). */
  readonly settings?: Record<string, unknown>;
  complete(request: ModelRequest): Promise<ModelReply>;
}

/** A failed model API call. The loop retries the retryable ones with backoff. */
export class ModelApiError extends Error {
  readonly retryable: boolean;
  /** How long the API asked us to wait (retry-after), if it said. */
  readonly retryAfterMs: number | undefined;
  constructor(message: string, retryable = true, retryAfterMs?: number) {
    super(message);
    this.name = "ModelApiError";
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}
