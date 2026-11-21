// The runner's pure parts: the only commands it can run, and how it reads an
// investigation's transcript for the page. Unit-tested in lab/tests/runner.test.ts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const VARIANTS = ["bare", "full"] as const;
export type Variant = (typeof VARIANTS)[number];

/** opus and haiku: real models through the egress gateway. scripted: the hand solution, no API calls. */
export const MODEL_CHOICES = ["opus", "haiku", "scripted"] as const;
export type ModelChoice = (typeof MODEL_CHOICES)[number];
export const MODEL_IDS: Record<Exclude<ModelChoice, "scripted">, string> = { opus: "anthropic:claude-opus-5-5", haiku: "anthropic:claude-haiku-5-5" };
export const MODEL_NAMES: Record<ModelChoice, string> = { opus: "Claude Opus 5.5", haiku: "Claude Haiku 5.5", scripted: "Scripted (no API calls)" };

/** Scenario folder names, and anything else the runner passes to make, must match this. */
export const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The runner's own results folders (absolute, no spaces): they end up in a make variable. */
export const SAFE_PATH = /^\/[A-Za-z0-9_./-]+$/;

export const isVariant = (v: unknown): v is Variant => typeof v === "string" && (VARIANTS as readonly string[]).includes(v);
export const isModelChoice = (v: unknown): v is ModelChoice => typeof v === "string" && (MODEL_CHOICES as readonly string[]).includes(v);

export type Argv = string[];

export function breakArgv(scenario: string, known: readonly string[]): Argv | null {
  if (!SAFE_ID.test(scenario) || !known.includes(scenario)) return null;
  return ["make", "--no-print-directory", "break", `SCENARIO=${scenario}`];
}

export function resetArgv(): Argv {
  return ["make", "--no-print-directory", "reset-shop", "app"];
}

/**
 * One run of `make eval` against the cluster as it is. lab/evals/run.ts refreshes
 * the investigator's token, checks that the active scenario is this one, runs
 * the harness in the sandbox and grades the result.
 */
export function investigateArgv(
  a: { scenario: string; variant: unknown; model: unknown; resultsDir: string },
  known: readonly string[],
): Argv | null {
  if (!SAFE_ID.test(a.scenario) || !known.includes(a.scenario)) return null;
  if (!isVariant(a.variant) || !isModelChoice(a.model) || !SAFE_PATH.test(a.resultsDir)) return null;
  const model = a.model === "scripted" ? `fake:${a.scenario}` : MODEL_IDS[a.model];
  return [
    "make",
    "--no-print-directory",
    "eval",
    `SCENARIO=${a.scenario}`,
    `VARIANT=${a.variant}`,
    `MODEL=${model}`,
    `EVAL_FLAGS=--no-setup --results ${a.resultsDir}`,
  ];
}

/** Per string field of an event, so one huge bare-loop result can't flood the page. */
export const FIELD_CAP = 20_000;

function capStrings(value: unknown, cap: number): unknown {
  if (typeof value === "string") {
    return value.length > cap ? `${value.slice(0, cap)}\n[… ${value.length - cap} more characters not shown on the page]` : value;
  }
  if (Array.isArray(value)) return value.map((v) => capStrings(v, cap));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, capStrings(v, cap)]));
  return value;
}

/**
 * Transcript events from index `since`, read from a file the harness is still
 * appending to: only complete lines count. The system prompt is left out.
 */
export function readEvents(path: string, since: number, cap = FIELD_CAP): { events: Record<string, unknown>[]; total: number } {
  if (!existsSync(path)) return { events: [], total: 0 };
  const text = readFileSync(path, "utf8");
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  const lines = complete.split("\n").filter(Boolean);
  const events: Record<string, unknown>[] = [];
  for (const line of lines.slice(Math.max(0, since))) {
    try {
      const { system: _system, ...event } = JSON.parse(line) as Record<string, unknown>;
      events.push(capStrings(event, cap) as Record<string, unknown>);
    } catch {
      events.push({ type: "unreadable" });
    }
  }
  return { events, total: lines.length };
}

/** The one run folder lab/evals/run.ts made under a fresh results folder. */
export function runDir(resultsDir: string): string | null {
  if (!existsSync(resultsDir)) return null;
  const run = readdirSync(resultsDir, { withFileTypes: true }).find((e) => e.isDirectory());
  return run ? join(resultsDir, run.name) : null;
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** The finished run: the harness's result, the grade and the cost, or null while it runs. */
export function readOutcome(resultsDir: string): { result: any; grade: any; costUsd: number | null } | null {
  const run = runDir(resultsDir);
  if (!run) return null;
  const result = readJson(join(run, "result.json"));
  if (!result) return null;
  return { result, grade: readJson(join(run, "grade.json")), costUsd: readJson(join(run, "summary.json"))?.costUsd ?? null };
}

/** Whether the egress gateway is up and has a key, from its own log line at start. */
export function gatewayKeyState(log: string): "loaded" | "missing" | "unknown" {
  const loaded = log.lastIndexOf("API key loaded");
  const missing = Math.max(log.lastIndexOf("no API key"), log.lastIndexOf("doesn't look like a key"));
  if (loaded < 0 && missing < 0) return "unknown";
  return loaded > missing ? "loaded" : "missing";
}
