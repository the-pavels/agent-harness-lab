// A scripted fake model: replays fixed replies, so the loop can be tested
// without an API key. A step can also be a function of the request, which lets
// a script quote whatever the cluster really returned.
//
// The harness ships no scripts of its own. Scripts that solve a particular
// cluster's faults belong with that cluster (the lab's hand solutions are in
// lab/scenarios/solutions.ts) and are loaded by path with loadScripts().
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ModelApiError, type Model, type ModelReply, type ModelRequest } from "./model.ts";

export type ScriptedReply =
  | { text?: string; calls?: { name: string; input: unknown }[]; stopReason?: string; refusal?: ModelReply["refusal"] }
  | { fail: string; retryable?: boolean; retryAfterMs?: number };
export type ScriptStep = ScriptedReply | ((request: ModelRequest) => ScriptedReply);

export class ScriptedModel implements Model {
  readonly name: string;
  readonly requests: ModelRequest[] = [];
  private readonly steps: ScriptStep[];
  private readonly repeatLast: boolean;
  private position = 0;
  private nextId = 1;

  constructor(name: string, steps: ScriptStep[], opts: { repeatLast?: boolean } = {}) {
    this.name = name;
    this.steps = steps;
    this.repeatLast = opts.repeatLast ?? false;
  }

  async complete(request: ModelRequest): Promise<ModelReply> {
    // Snapshot: the loop keeps appending to the same messages array.
    this.requests.push({ ...request, messages: [...request.messages], tools: [...request.tools] });
    const index = this.repeatLast ? Math.min(this.position, this.steps.length - 1) : this.position;
    this.position++;
    const step = this.steps[index];
    if (!step) throw new ModelApiError(`the script has no reply number ${this.position}`, false);
    const reply = typeof step === "function" ? step(request) : step;
    if ("fail" in reply) throw new ModelApiError(reply.fail, reply.retryable ?? true, reply.retryAfterMs);
    const toolCalls = (reply.calls ?? []).map((c) => ({ id: `fake_${this.nextId++}`, name: c.name, input: c.input }));
    const text = reply.text ?? "";
    return {
      text,
      toolCalls,
      // Rough token counts (4 characters per token), so token budgets behave plausibly.
      usage: { inputTokens: Math.ceil(JSON.stringify(request).length / 4), outputTokens: Math.ceil((text.length + JSON.stringify(toolCalls).length) / 4) },
      stopReason: reply.stopReason ?? (toolCalls.length ? "tool_use" : "end_turn"),
      ...(reply.refusal ? { refusal: reply.refusal } : {}),
    };
  }
}

/** The latest tool result the model has seen: its call_id and full text. */
export function lastToolResult(request: ModelRequest): { callId: string; content: string } | null {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const m = request.messages[i]!;
    if (m.role !== "tool") continue;
    const r = m.results[m.results.length - 1];
    if (!r) continue;
    const callId = /^call_id: (t\d+)/.exec(r.content)?.[1] ?? "";
    return { callId, content: r.content };
  }
  return null;
}

/**
 * Scripts come in two families, because the bare loop's kubectl passthrough and
 * the full harness's four tools need different calls for the same route.
 */
export type ToolFamily = "passthrough" | "tools";
export type ScriptLibrary = Record<ToolFamily, Record<string, ScriptStep[]>>;

/** Loads a module that exports `scripts: ScriptLibrary`, such as lab/scenarios/solutions.ts. */
export async function loadScripts(path: string): Promise<ScriptLibrary> {
  const mod = (await import(pathToFileURL(resolve(path)).href)) as { scripts?: Partial<ScriptLibrary> };
  const { passthrough, tools } = mod.scripts ?? {};
  if (!passthrough || !tools) throw new Error(`${path} doesn't export scripts with "passthrough" and "tools"`);
  return { passthrough, tools };
}

/** The script for one name and tool family, or undefined. */
export function pickScript(library: ScriptLibrary, family: ToolFamily, name: string): ScriptStep[] | undefined {
  const scripts = library[family];
  return Object.hasOwn(scripts, name) ? scripts[name] : undefined;
}
