// Budgets: tool calls, model turns, wall clock and tokens per run.
import type { Usage } from "./model.ts";

export type Limits = {
  maxToolCalls: number; // a published test of another Kubernetes investigator saw 5 to 12 per question; 15 leaves room
  maxModelTurns: number; // stops a model that keeps replying without calling tools
  maxSeconds: number;
  maxTokens: number; // input + output, summed over turns (each turn re-sends the context)
  maxSubmitAttempts: number; // the first try plus two retries
};

export const DEFAULT_LIMITS: Limits = {
  maxToolCalls: 15,
  maxModelTurns: 25,
  maxSeconds: 300,
  maxTokens: 300_000,
  maxSubmitAttempts: 3,
};

export class Budget {
  readonly limits: Limits;
  private readonly now: () => number;
  private readonly startedAt: number;
  toolCalls = 0;
  modelTurns = 0;
  inputTokens = 0; // whole prompts, cached or not
  outputTokens = 0;
  cacheReadTokens = 0;
  cacheWriteTokens = 0;

  constructor(limits: Limits, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
    this.startedAt = now();
  }

  addTurn(usage: Usage): void {
    this.modelTurns++;
    this.inputTokens += usage.inputTokens;
    this.outputTokens += usage.outputTokens;
    this.cacheReadTokens += usage.cacheReadTokens ?? 0;
    this.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
  }

  canCallTool(): boolean {
    return this.toolCalls < this.limits.maxToolCalls;
  }

  elapsedMs(): number {
    return this.now() - this.startedAt;
  }

  /** Why the run must stop, or null while there is room. */
  exhausted(): string | null {
    const l = this.limits;
    if (this.toolCalls >= l.maxToolCalls) return `all ${l.maxToolCalls} tool calls used`;
    if (this.modelTurns >= l.maxModelTurns) return `all ${l.maxModelTurns} model turns used`;
    if (this.elapsedMs() >= l.maxSeconds * 1000) return `the ${l.maxSeconds}s time limit was reached`;
    if (this.inputTokens + this.outputTokens >= l.maxTokens) return `the ${l.maxTokens}-token limit was reached`;
    return null;
  }
}
