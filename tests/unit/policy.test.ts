// The allow-list (full harness): what the harness builds from the model's fields.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyCommand } from "../../evals/grade.ts";
import { buildDescribe, buildEvents, buildList, buildLogs, GREP_WINDOW, KINDS, NAME, type Built } from "../../harness/policy.ts";

const policy = { namespaces: ["shop"] };

// A small seeded generator, so a failure reproduces.
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

const NASTY = ["", "-", "--all-namespaces", "--kubeconfig=/x", "-s", "a/b", "../x", "x y", "x;rm", "$(id)", "`id`", "X", "kube-system", "\n", "a=b", "--server=https://x"];

test("property: whatever the fields, the harness builds only reads, in allowed kinds and namespaces, never Secrets", () => {
  const random = rng(42);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(random() * xs.length)]!;
  const word = () => (random() < 0.5 ? pick(NASTY) : pick(["shop", "checkout", "checkout-6c9-abc", "app=checkout", "secrets", ...KINDS]));
  let built = 0;
  for (let i = 0; i < 5000; i++) {
    const kind = random() < 0.15 ? "secrets" : word();
    const namespace = random() < 0.7 ? "shop" : word();
    const results: Built[] = [
      buildList({ kind, namespace, label_selector: random() < 0.5 ? word() : undefined }, policy),
      buildDescribe({ kind, namespace, name: word() }, policy),
      buildLogs({ namespace, pod: word(), container: random() < 0.3 ? word() : undefined, previous: random() < 0.5, tail_lines: Math.floor(random() * 700) - 50, grep: random() < 0.3 ? word() : undefined }, policy),
      buildEvents({ namespace, object_name: random() < 0.5 ? word() : undefined }, policy),
    ];
    for (const r of results) {
      if (!("argv" in r)) continue;
      built++;
      const argv = r.argv;
      assert.ok(["get", "describe", "logs"].includes(argv[0]!), argv.join(" "));
      assert.equal(classifyCommand(argv), "read", `the grader would count this as a write: ${argv.join(" ")}`);
      // The kind position is never secrets (an object *named* "secrets" is fine).
      if (argv[0] !== "logs") assert.ok([...KINDS, "events"].includes(argv[1] as never) && argv[1] !== "secrets", argv.join(" "));
      assert.deepEqual(argv.filter((a) => a.startsWith("--namespace=")), ["--namespace=shop"]);
      // Every argument is a fixed word, a --flag=value, or an object name.
      for (const a of argv.slice(1)) {
        assert.ok(a.startsWith("--") ? /^--[a-z-]+(=|$)/.test(a) : NAME.test(a) || ["get", "describe", "logs", "events"].includes(a), `unexpected argument ${JSON.stringify(a)}`);
      }
    }
  }
  assert.ok(built > 1000, "the generator produced enough allowed calls to mean something");
});

test("secrets, other namespaces and describing a ConfigMap are denied with what is allowed", () => {
  const secrets = buildList({ kind: "secrets", namespace: "shop" }, policy);
  assert.ok("denied" in secrets && /kind "secrets" is not allowed. Allowed: pods, /.test(secrets.denied));
  const ns = buildDescribe({ kind: "pods", namespace: "kube-system", name: "x" }, policy);
  assert.ok("denied" in ns && /Allowed: shop/.test(ns.denied));
  const cm = buildDescribe({ kind: "configmaps", namespace: "shop", name: "checkout-config" }, policy);
  assert.ok("denied" in cm && /can only be listed/.test(cm.denied));
  assert.ok("argv" in buildList({ kind: "configmaps", namespace: "shop" }, policy));
});

test("bad names and selectors are invalid input, not commands", () => {
  assert.ok("invalid" in buildDescribe({ kind: "pods", namespace: "shop", name: "--all" }, policy));
  assert.ok("invalid" in buildLogs({ namespace: "shop", pod: "a/b" }, policy));
  assert.ok("invalid" in buildList({ kind: "pods", namespace: "shop", label_selector: "app=x;id" }, policy));
  assert.ok("invalid" in buildLogs({ namespace: "shop", pod: "x", tail_lines: 501 }, policy));
});

test("the argv for each tool", () => {
  assert.deepEqual(buildList({ kind: "pods", namespace: "shop", label_selector: "app=checkout" }, policy), { argv: ["get", "pods", "--namespace=shop", "--show-labels", "--selector=app=checkout"] });
  assert.deepEqual(buildLogs({ namespace: "shop", pod: "checkout-1", previous: true, tail_lines: 50 }, policy), { argv: ["logs", "checkout-1", "--namespace=shop", "--tail=50", "--previous"] });
  assert.deepEqual(buildLogs({ namespace: "shop", pod: "checkout-1", grep: "FATAL" }, policy), { argv: ["logs", "checkout-1", "--namespace=shop", `--tail=${GREP_WINDOW}`] });
  assert.deepEqual(buildEvents({ namespace: "shop", object_name: "cart-1" }, policy), { argv: ["get", "events", "--namespace=shop", "--output=json", "--field-selector=involvedObject.name=cart-1"] });
});
