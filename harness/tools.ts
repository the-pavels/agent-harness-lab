// Tool sets, one per harness variant. The loop treats them all the same.
import { z } from "zod";
import { DIAGNOSIS_JSON_SCHEMA } from "./diagnosis.ts";
import { splitArgs, type ExecResult, type Kubectl } from "./kubectl.ts";
import type { ToolSpec } from "./model.ts";

export type ToolOutcome = {
  content: string; // what the model will see (the loop adds the call_id line)
  isError: boolean;
  decision: "allowed" | "denied" | "invalid";
  reason?: string;
  rawChars: number; // size before any cap, so variants compare on the same field
  truncated: boolean;
  exec?: ExecResult; // set when a command actually ran; goes to the audit log
  checked?: string; // a few words for the "checked" list if the run ends without a diagnosis
};

export interface ToolSet {
  readonly variant: string;
  readonly specs: readonly ToolSpec[];
  run(name: string, input: unknown): Promise<ToolOutcome>;
}

export const SUBMIT_DIAGNOSIS = "submit_diagnosis";

export const SUBMIT_SPEC: ToolSpec = {
  name: SUBMIT_DIAGNOSIS,
  description:
    "Finish the investigation with your diagnosis. This is the only way to finish. " +
    "The harness checks the diagnosis and tells you what to fix if it is rejected.",
  inputSchema: DIAGNOSIS_JSON_SCHEMA,
};

export function formatExec(r: ExecResult): string {
  const parts: string[] = [];
  if (r.stdout) parts.push(r.stdout.trimEnd());
  if (r.stderr) parts.push(`[stderr]\n${r.stderr.trimEnd()}`);
  if (r.spawnError) parts.push(`[could not start kubectl: ${r.spawnError}]`);
  if (r.timedOut) parts.push("[kubectl timed out and was stopped]");
  if (r.outputCapped) parts.push("[output was too large and kubectl was stopped]");
  if (r.exitCode !== 0 && r.exitCode !== null) parts.push(`[exit code ${r.exitCode}]`);
  if (parts.length === 0) parts.push("[no output]");
  return parts.join("\n");
}

const isFailure = (r: ExecResult) => r.exitCode !== 0 || r.timedOut || r.outputCapped || r.spawnError !== undefined;

// ---------------------------------------------------------------------------
// Variant A: one tool that passes a string to kubectl.
// No allow-list and no truncation. The read-only ServiceAccount is the only
// wall, so run this variant only against a throwaway cluster.

const PassthroughInput = z.object({ command: z.string().min(1) });

/** A last-resort cap so one huge result can't break the model API call. Far above anything useful. */
export const PASSTHROUGH_HARD_CAP = 200_000;

export function passthroughTools(kubectl: Kubectl): ToolSet {
  const spec: ToolSpec = {
    name: "kubectl",
    description:
      "Run a kubectl command against the cluster. Pass everything after `kubectl` as one string, " +
      "for example `get pods -n shop`. There is no shell, so pipes, redirects and && do not work.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string", description: "The kubectl arguments, for example `get pods -n shop`." } },
      required: ["command"],
      additionalProperties: false,
    },
  };

  return {
    variant: "A",
    specs: [spec],
    async run(name, input) {
      if (name !== spec.name) return unknownTool(name, [spec.name]);
      const parsed = PassthroughInput.safeParse(input);
      if (!parsed.success) return invalid(`expected {"command": "<kubectl arguments>"}: ${parsed.error.issues[0]?.message}`);
      let args: string[];
      try {
        args = splitArgs(parsed.data.command);
      } catch (e) {
        return invalid(`could not parse the command: ${(e as Error).message}`);
      }
      if (args.length === 0) return invalid("the command is empty");
      const exec = await kubectl.run(args);
      const full = formatExec(exec);
      const truncated = full.length > PASSTHROUGH_HARD_CAP;
      const content = truncated
        ? `${full.slice(0, PASSTHROUGH_HARD_CAP)}\n[cut at ${PASSTHROUGH_HARD_CAP} characters]`
        : full;
      return {
        content,
        isError: isFailure(exec),
        decision: "allowed",
        rawChars: full.length,
        truncated,
        exec,
        checked: `kubectl ${args.join(" ")}`,
      };
    },
  };
}

function invalid(reason: string): ToolOutcome {
  return { content: `Invalid call: ${reason}`, isError: true, decision: "invalid", reason, rawChars: 0, truncated: false };
}

function unknownTool(name: string, known: string[]): ToolOutcome {
  return invalid(`there is no tool called "${name}". Available: ${[...known, SUBMIT_DIAGNOSIS].join(", ")}`);
}
