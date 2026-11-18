// realKubectl against a stand-in script: environment, working directory, timeout and output cap.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { realKubectl } from "../../harness/kubectl.ts";

const dir = mkdtempSync(join(tmpdir(), "fake-kubectl-"));
const bin = join(dir, "kubectl");
writeFileSync(
  bin,
  `#!/bin/sh
case "$1" in
  env) env | sort; echo "cwd=$(pwd)"; ls -A ;;
  sleep) sleep 5 ;;
  flood) i=0; while [ $i -lt 20000 ]; do echo "line $i of a very chatty log"; i=$((i+1)); done ;;
  fail) echo "Error from server (Forbidden): nope" >&2; exit 1 ;;
  *) printf '%s\\n' "$@" ;;
esac
`,
);
chmodSync(bin, 0o755);

test("the child sees only the investigator kubeconfig, a scratch HOME and an empty cwd", async () => {
  process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
  process.env.KUBECONFIG = "/admin.yaml";
  const k = realKubectl({ kubectl: bin, kubeconfig: "/investigator.yaml" });
  const r = await k.run(["env"]);
  const lines = r.stdout.trim().split("\n");
  const vars = lines.filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split("=")[0]);
  assert.ok(r.stdout.includes("KUBECONFIG=/investigator.yaml\n"));
  assert.ok(!r.stdout.includes("sk-should-not-leak"));
  assert.ok(!r.stdout.includes("/admin.yaml"));
  // sh adds PWD, SHLVL and _ itself.
  assert.deepEqual(vars.filter((v) => !["PWD", "SHLVL", "_"].includes(v!)).sort(), ["HOME", "KUBECONFIG", "PATH"]);
  const cwd = lines.find((l) => l.startsWith("cwd="))!.slice(4);
  assert.ok(lines.at(-1)!.startsWith("cwd="), "ls -A of the working directory printed nothing");
  assert.deepEqual(readdirSync(cwd), []);
});

test("arguments arrive as separate words, not through a shell", async () => {
  const r = await realKubectl({ kubectl: bin, kubeconfig: "/k" }).run(["get", "pods; rm -rf /", "$(id)"]);
  assert.equal(r.stdout, "get\npods; rm -rf /\n$(id)\n");
});

test("a slow command is stopped at the timeout", async () => {
  const r = await realKubectl({ kubectl: bin, kubeconfig: "/k", timeoutMs: 200 }).run(["sleep"]);
  assert.equal(r.timedOut, true);
  assert.ok(r.ms < 2000);
});

test("output past the cap stops the command", async () => {
  const r = await realKubectl({ kubectl: bin, kubeconfig: "/k", maxBytes: 10_000 }).run(["flood"]);
  assert.equal(r.outputCapped, true);
  assert.ok(r.stdout.length < 80_000);
});

test("stderr and the exit code come back", async () => {
  const r = await realKubectl({ kubectl: bin, kubeconfig: "/k" }).run(["fail"]);
  assert.equal(r.exitCode, 1);
  assert.match(r.stderr, /Forbidden/);
});
