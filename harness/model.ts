// The model behind a small interface, so the loop never depends on one
// provider. The only implementation for now is the scripted fake (fake.ts).

/** A tool call as the model sent it. `id` is the provider's id, not the harness's t1, t2... */
export type ToolCall = { id: string; name: string; input: unknown };

export type ToolResult = { callId: string; content: string; isError: boolean };

export type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; text: string; toolCalls: ToolCall[] }
  | { role: "tool"; results: ToolResult[] };

export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };

export type Usage = { inputTokens: number; outputTokens: number };

export type ModelRequest = {
  system: string;
  messages: readonly Message[];
  tools: readonly ToolSpec[];
};

export type ModelReply = {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  stopReason: string;
};

export interface Model {
  readonly name: string;
  complete(request: ModelRequest): Promise<ModelReply>;
}

/** A failed model API call. The loop retries the retryable ones with backoff. */
export class ModelApiError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = true) {
    super(message);
    this.name = "ModelApiError";
    this.retryable = retryable;
  }
}
