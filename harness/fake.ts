// A scripted fake model: replays fixed replies, so the loop can be tested
// without an API key. A step can also be a function of the request, which lets
// a script quote whatever the cluster really returned.
import { asKubectl, TOOL_SCRIPTS } from "./fake-tools.ts";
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
 * Hand-written solutions for running the whole pipeline without a model.
 * They follow a fixed route but read the real tool output, so pointed at the
 * wrong cluster state they produce a wrong diagnosis and the grader fails them.
 * One set per tool family: variant A's kubectl passthrough, and the four tools
 * of variants B and C (fake-tools.ts).
 */
const PASSTHROUGH_SCRIPTS: Record<string, ScriptStep[]> = {
  "01-bad-image": [
    { text: "Looking at the pods first.", calls: [{ name: "kubectl", input: { command: "get pods -n shop" } }] },
    { text: "Describing the checkout pods.", calls: [{ name: "kubectl", input: { command: "describe pods -n shop -l app=checkout" } }] },
    (request) => {
      const last = lastToolResult(request);
      const imageLine = last?.content.split("\n").find((l) => /^\s*Image:\s+\S*checkout/.test(l));
      const image = imageLine?.trim().replace(/^Image:\s+/, "") ?? "unknown";
      const tag = image.includes(":") ? image.slice(image.lastIndexOf(":") + 1) : "unknown";
      return {
        calls: [
          {
            name: "submit_diagnosis",
            input: {
              status: "diagnosed",
              category: "image_pull",
              resource: { kind: "Deployment", namespace: "shop", name: "checkout" },
              summary: `checkout pods cannot start because image ${image} cannot be pulled: tag ${tag} does not exist in the registry.`,
              evidence: imageLine && last ? [{ call_id: last.callId, quote: imageLine.trim() }] : [],
              suggested_next_step: "Point the checkout Deployment at an image tag that exists.",
              checked: ["pods in shop", "describe of the checkout pods"],
            },
          },
        ],
      };
    },
  ],
};

// Variant A: scenario 01 is written by hand for kubectl (the model-path checks
// use it); the rest are the four-tool routes translated to kubectl commands.
const PASSTHROUGH: Record<string, ScriptStep[]> = {
  ...Object.fromEntries(Object.entries(TOOL_SCRIPTS).map(([name, steps]) => [name, asKubectl(steps)])),
  ...PASSTHROUGH_SCRIPTS,
};

export const FAKE_SCRIPTS = { passthrough: PASSTHROUGH, tools: TOOL_SCRIPTS } as const;
export type ToolFamily = keyof typeof FAKE_SCRIPTS;

/** The script for a scenario and tool family, or undefined. */
export function fakeScript(family: ToolFamily, name: string): ScriptStep[] | undefined {
  const scripts: Record<string, ScriptStep[]> = FAKE_SCRIPTS[family];
  return Object.hasOwn(scripts, name) ? scripts[name] : undefined;
}
