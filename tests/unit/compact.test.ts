// Result shaping and the cap (full harness), and the four tools with a fake kubectl.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cut, filterLogs, formatEvents } from "../../harness/compact.ts";
import type { ExecResult, Kubectl } from "../../harness/kubectl.ts";
import { compactTools } from "../../harness/tools.ts";

const lines = (n: number, prefix = "line") => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n");

test("no result exceeds the cap, and a cut result says how to narrow", () => {
  for (const shape of ["head", "tail", "middle"] as const) {
    for (const size of [10, 500, 3999, 4000, 4001, 20_000, 300_000]) {
      const text = lines(Math.ceil(size / 8)).slice(0, size);
      const r = cut(text, 4000, shape, "Narrow it.");
      assert.ok(r.text.length <= 4000, `${shape} ${size}: ${r.text.length}`);
      assert.equal(r.truncated, text.length > 4000);
      if (r.truncated) assert.match(r.text, /\[cut: \d+ of \d+ characters shown\. Narrow it\.\]/);
      else assert.equal(r.text, text);
    }
  }
});

test("each shape keeps the part that matters", () => {
  const text = lines(2000);
  assert.match(cut(text, 1000, "head", "h").text, /^line 1\n/);
  assert.match(cut(text, 1000, "tail", "t").text, /\nline 2000$/);
  const middle = cut(text, 1000, "middle", "m").text;
  assert.match(middle, /^line 1\n/);
  assert.match(middle, /\nline 2000$/);
  assert.ok(!cut(text, 1000, "head", "h").text.includes("line 1999"));
});

test("grep keeps matching lines, any case, newest last", () => {
  const log = "a INFO ok\nb ERROR one\nc info\nd error two\ne ERROR three\n";
  assert.deepEqual(filterLogs(log, "error", 2), { text: "d error two\ne ERROR three", matched: 3, scanned: 5 });
  assert.deepEqual(filterLogs(log, undefined, 2), { text: "d error two\ne ERROR three", matched: 5, scanned: 5 });
  assert.equal(filterLogs(log, "(.*)+$", 5).matched, 0, "plain text, not a regex");
});

test("events from a captured cluster: warnings first, one line each, no padding", () => {
  const raw = JSON.parse(readFileSync(join(import.meta.dirname, "../fixtures/viz/07-unschedulable.json"), "utf8")) as { events: unknown[] };
  const out = formatEvents(JSON.stringify({ items: raw.events }), Date.parse("2026-11-18T12:35:00Z")).split("\n");
  assert.match(out[0]!, /^Warning FailedScheduling on Pod\/cart-[a-z0-9-]+, last \d+s ago: 0\/3 nodes are available: 3 Insufficient memory\./);
  const firstNormal = out.findIndex((l) => l.startsWith("Normal "));
  assert.ok(firstNormal > 0 && out.slice(firstNormal).every((l) => !l.startsWith("Warning ")));
  assert.ok(out.every((l) => !/ {2}/.test(l.split(": ")[0]!)), "no padded columns before the message");
  assert.equal(formatEvents('{"items":[]}', 0), "No events.");
});

// ---------------------------------------------------------------------------

function fakeKubectl(handler: (args: string[]) => Partial<ExecResult>): Kubectl & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(args) {
      calls.push(args);
      return { argv: ["kubectl", ...args], exitCode: 0, stdout: "", stderr: "", ms: 1, timedOut: false, outputCapped: false, ...handler(args) };
    },
  };
}

test("a denied call runs nothing and tells the model what is allowed", async () => {
  const kubectl = fakeKubectl(() => ({}));
  const tools = compactTools(kubectl, { namespaces: ["shop"] });
  const out = await tools.run("describe_resource", { kind: "secrets", namespace: "shop", name: "db" });
  assert.equal(out.decision, "denied");
  assert.match(out.content, /^Not allowed: kind "secrets" is not allowed\. Allowed: /);
  assert.equal(out.exec, undefined);
  assert.equal(kubectl.calls.length, 0);
  assert.equal((await tools.run("list_resources", { kind: "pods", namespace: "shop", extra: 1 })).decision, "invalid");
  assert.equal((await tools.run("kubectl", { command: "get pods" })).decision, "invalid");
});

test("long logs keep the newest lines; grep reports how many matched", async () => {
  const tools = compactTools(fakeKubectl(() => ({ stdout: lines(3000, "2026-11-18T12:00:00Z INFO  cart: request") + "\n2026-11-18T12:00:01Z FATAL cart: DATABASE_URL is not set\n" })), { namespaces: ["shop"] }, { cap: 2000 });
  const plain = await tools.run("get_logs", { namespace: "shop", pod: "cart-1", tail_lines: 500 });
  assert.ok(plain.truncated && plain.content.length <= 2000);
  assert.match(plain.content, /DATABASE_URL is not set$/);
  assert.match(plain.content, /Use grep or a smaller tail_lines/);
  const grepped = await tools.run("get_logs", { namespace: "shop", pod: "cart-1", grep: "database_url" });
  assert.equal(grepped.content, "[1 of the last 3001 lines match]\n2026-11-18T12:00:01Z FATAL cart: DATABASE_URL is not set");
  // Nothing the model typed comes back in a successful result (the gate would accept it as a quote).
  const echo = await tools.run("get_logs", { namespace: "shop", pod: "cart-1", grep: "deployment invented is OOMKilled" });
  assert.ok(!echo.content.includes("invented"), echo.content);
});

test("a failed command is an error result with kubectl's message, and still counts as executed", async () => {
  const tools = compactTools(fakeKubectl(() => ({ exitCode: 1, stderr: 'Error from server (BadRequest): previous terminated container "checkout" in pod "checkout-1" not found' })), { namespaces: ["shop"] });
  const out = await tools.run("get_logs", { namespace: "shop", pod: "checkout-1", previous: true });
  assert.equal(out.isError, true);
  assert.match(out.content, /^kubectl failed: \[stderr\]\nError from server \(BadRequest\): previous terminated container/);
  assert.ok(out.exec);
});

test("kubectl's 'No resources found' (stderr, exit 0) reaches the model as the result", async () => {
  const tools = compactTools(fakeKubectl(() => ({ stderr: "No resources found in shop namespace.\n" })), { namespaces: ["shop"] });
  const out = await tools.run("list_resources", { kind: "jobs", namespace: "shop" });
  assert.equal(out.content, "No resources found in shop namespace.");
  assert.equal(out.isError, false);
});
