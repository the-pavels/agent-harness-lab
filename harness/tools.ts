// The two tool sets the variants choose between: the bare loop's kubectl passthrough and
// the full harness's four tools. The loop treats them the same.
import { z } from "zod";
import { redact } from "./redact.ts";
import { DIAGNOSIS_JSON_SCHEMA, DIAGNOSIS_JSON_SCHEMA_NO_DEFINITIONS } from "./diagnosis.ts";
import { splitArgs, type ExecResult, type Kubectl } from "./kubectl.ts";
import { cut, filterLogs, formatEvents, type CutShape } from "./compact.ts";
import type { ToolSpec } from "./model.ts";
import { buildDescribe, buildEvents, buildList, buildLogs, DEFAULT_TAIL, GREP_WINDOW, KINDS, MAX_TAIL, type Built, type Policy } from "./policy.ts";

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

/**
 * The submit_diagnosis tool. Every variant uses the default; the full-no-strict
 * and full-no-definitions variants (variants.ts) each turn one option off.
 */
export function submitSpec(o: { strict: boolean; definitions: boolean } = { strict: true, definitions: true }): ToolSpec {
  return {
    name: SUBMIT_DIAGNOSIS,
    description:
      "Finish the investigation with your diagnosis. This is the only way to finish. " +
      "The harness checks the diagnosis and tells you what to fix if it is rejected.",
    inputSchema: o.definitions ? DIAGNOSIS_JSON_SCHEMA : DIAGNOSIS_JSON_SCHEMA_NO_DEFINITIONS,
    ...(o.strict ? { strict: true } : {}),
  };
}

export const SUBMIT_SPEC: ToolSpec = submitSpec();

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
// The bare loop: one tool that passes a string to kubectl.
// No allow-list and no truncation. The read-only ServiceAccount is the only
// wall, so run this variant only against a throwaway cluster. The
// full-no-tools variant uses it too, with credentials redacted.

const PassthroughInput = z.object({ command: z.string().min(1) });

/** A last-resort cap so one huge result can't break the model API call. Far above anything useful. */
export const PASSTHROUGH_HARD_CAP = 200_000;

export function passthroughTools(kubectl: Kubectl, opts: { redact?: boolean } = {}): ToolSet {
  const clean = opts.redact ? redact : (s: string) => s;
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
    variant: "bare",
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
      const full = clean(formatExec(exec));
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

// ---------------------------------------------------------------------------
// The full harness: four purpose-built tools. Structured arguments, an
// allow-list (policy.ts), compact output with credentials redacted (redact.ts),
// and a cap on every result with a notice that says how to narrow the next call.

/**
 * Characters per result, notice included. Measured over the hand solutions of
 * an earlier suite of 12 scenarios (five of the current eight among them): the largest
 * describe was 3,183 characters, lists and logs stayed under 1,600, and only
 * namespace-wide events went over (7,199, cut with warnings first). In a pod's describe the facts that matter (image, last
 * termination reason, probes) sat between characters 560 and 1,330 and the
 * events started after 2,000, so a middle cut at this cap would keep both
 * (no describe reached the cap, so that cut never ran on real output). Revisit
 * with real-model transcripts, which take longer routes.
 */
export const DEFAULT_RESULT_CAP = 4000;

const kindProperty = { type: "string", enum: [...KINDS], description: "The kind, plural and lowercase. Secrets are not available." };
const namespaceProperty = { type: "string", description: "The namespace." };

const ListInput = z.object({ kind: z.string(), namespace: z.string(), label_selector: z.string().optional() }).strict();
const DescribeInput = z.object({ kind: z.string(), namespace: z.string(), name: z.string() }).strict();
const LogsInput = z
  .object({ namespace: z.string(), pod: z.string(), container: z.string().optional(), previous: z.boolean().optional(), tail_lines: z.number().optional(), grep: z.string().min(1).optional() })
  .strict();
const EventsInput = z.object({ namespace: z.string(), object_name: z.string().optional() }).strict();

export const COMPACT_SPECS: ToolSpec[] = [
  {
    name: "list_resources",
    description:
      "List objects of one kind in a namespace: a table of name, status, readiness, restarts, age and labels (columns vary by kind). " +
      "ConfigMaps can be listed but not described.",
    inputSchema: {
      type: "object",
      properties: {
        kind: kindProperty,
        namespace: namespaceProperty,
        label_selector: { type: "string", description: "Optional, for example app=checkout." },
      },
      required: ["kind", "namespace"],
      additionalProperties: false,
    },
  },
  {
    name: "describe_resource",
    description: "Describe one object: its spec, status, conditions and recent events. Long output keeps the start and the end.",
    inputSchema: {
      type: "object",
      properties: { kind: kindProperty, namespace: namespaceProperty, name: { type: "string", description: "The object's name." } },
      required: ["kind", "namespace", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "get_logs",
    description:
      `Log lines from one pod's container, newest last. Without grep: the last tail_lines lines (default ${DEFAULT_TAIL}, at most ${MAX_TAIL}). ` +
      `With grep: the last ${GREP_WINDOW} lines are searched for the text (plain text, any case) and the newest tail_lines matches are returned. ` +
      "Set previous to read the container that ran before the last restart, which is where a crash's cause usually is.",
    inputSchema: {
      type: "object",
      properties: {
        namespace: namespaceProperty,
        pod: { type: "string", description: "The pod's name." },
        container: { type: "string", description: "Optional; needed only when the pod has more than one container." },
        previous: { type: "boolean", description: "Read the previous container instance. Default false." },
        tail_lines: { type: "integer", minimum: 1, maximum: MAX_TAIL, description: `Default ${DEFAULT_TAIL}.` },
        grep: { type: "string", description: "Optional text to filter lines by." },
      },
      required: ["namespace", "pod"],
      additionalProperties: false,
    },
  },
  {
    name: "get_events",
    description: "Recent events in a namespace, warnings first, one per line. Pass object_name to see only one object's events.",
    inputSchema: {
      type: "object",
      properties: { namespace: namespaceProperty, object_name: { type: "string", description: "Optional, for example a pod's name." } },
      required: ["namespace"],
      additionalProperties: false,
    },
  },
];

export function compactTools(kubectl: Kubectl, policy: Policy, opts: { cap?: number; now?: () => number; redact?: boolean } = {}): ToolSet {
  const cap = opts.cap ?? DEFAULT_RESULT_CAP;
  // Redaction is on unless turned off, which only the full-no-redaction variant does.
  const clean = opts.redact === false ? (s: string) => s : redact;
  const now = opts.now ?? Date.now;
  const names = COMPACT_SPECS.map((s) => s.name);

  /** Runs the argv and shapes the output. `shape` turns kubectl's stdout into the text the model sees, before the cap. */
  async function execute(built: Built, checked: string, shape: (stdout: string) => string, cutShape: CutShape, hint: string): Promise<ToolOutcome> {
    if ("invalid" in built) return invalid(built.invalid);
    if ("denied" in built) return { content: `Not allowed: ${built.denied}`, isError: true, decision: "denied", reason: built.denied, rawChars: 0, truncated: false };
    const exec = await kubectl.run(built.argv);
    // Credentials come out first (redact.ts), so the cap can't leave half of one behind.
    if (isFailure(exec)) {
      const content = clean(`kubectl failed: ${formatExec({ ...exec, stdout: "" })}`);
      return { content, isError: true, decision: "allowed", rawChars: content.length, truncated: false, exec, checked };
    }
    // kubectl prints "No resources found" to stderr with exit code 0.
    const full = clean(shape(exec.stdout).trimEnd() || exec.stderr.trim() || "[no output]");
    const capped = cut(full, cap, cutShape, hint);
    return { content: capped.text, isError: false, decision: "allowed", rawChars: full.length, truncated: capped.truncated, exec, checked };
  }

  return {
    variant: "full",
    specs: COMPACT_SPECS,
    async run(name, input) {
      switch (name) {
        case "list_resources": {
          const a = ListInput.safeParse(input);
          if (!a.success) return invalid(describeIssue(a.error));
          const sel = a.data.label_selector ? ` (${a.data.label_selector})` : "";
          return execute(buildList(a.data, policy), `${a.data.kind} in ${a.data.namespace}${sel}`, (s) => s, "head", "Narrow it with label_selector.");
        }
        case "describe_resource": {
          const a = DescribeInput.safeParse(input);
          if (!a.success) return invalid(describeIssue(a.error));
          return execute(
            buildDescribe(a.data, policy),
            `describe ${a.data.kind}/${a.data.name}`,
            (s) => s,
            "middle",
            "The middle was cut; the start and the end (conditions, events) are kept. get_events and get_logs give more detail.",
          );
        }
        case "get_logs": {
          const a = LogsInput.safeParse(input);
          if (!a.success) return invalid(describeIssue(a.error));
          const keep = a.data.tail_lines ?? DEFAULT_TAIL;
          const which = `${a.data.previous ? "previous " : ""}logs of ${a.data.pod}${a.data.grep ? ` matching "${a.data.grep}"` : ""}`;
          return execute(
            buildLogs(a.data, policy),
            which,
            (s) => {
              const f = filterLogs(s, a.data.grep, keep);
              if (!a.data.grep) return f.text || "[no log lines]";
              // The header doesn't repeat the grep text: anything the model wrote that
              // comes back in a successful result could be quoted to the evidence gate.
              const header = `[${f.matched} of the last ${f.scanned} lines match${f.matched > keep ? `; the newest ${keep} are shown` : ""}]`;
              return f.matched ? `${header}\n${f.text}` : header;
            },
            "tail",
            "The newest lines are kept. Use grep or a smaller tail_lines to narrow.",
          );
        }
        case "get_events": {
          const a = EventsInput.safeParse(input);
          if (!a.success) return invalid(describeIssue(a.error));
          const of = a.data.object_name ? ` for ${a.data.object_name}` : "";
          return execute(buildEvents(a.data, policy), `events in ${a.data.namespace}${of}`, (s) => formatEvents(s, now()), "head", "Warnings come first. Pass object_name to see one object's events.");
        }
        default:
          return unknownTool(name, names);
      }
    },
  };
}

function describeIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "the input doesn't match the tool's schema";
  const where = issue.path.length ? `${issue.path.join(".")}: ` : "";
  return `${where}${issue.message}`;
}
