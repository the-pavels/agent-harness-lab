import assert from "node:assert/strict";
import { test } from "node:test";
import { splitArgs } from "../../harness/kubectl.ts";

test("splits plain words and drops a leading kubectl", () => {
  assert.deepEqual(splitArgs("kubectl get pods  -n shop"), ["get", "pods", "-n", "shop"]);
  assert.deepEqual(splitArgs("get pods -n shop"), ["get", "pods", "-n", "shop"]);
});

test("keeps quoted text together", () => {
  assert.deepEqual(splitArgs(`get pods -o jsonpath='{.items[*].metadata.name}'`), ["get", "pods", "-o", "jsonpath={.items[*].metadata.name}"]);
  assert.deepEqual(splitArgs(`logs pod -l "app=a b"`), ["logs", "pod", "-l", "app=a b"]);
  assert.deepEqual(splitArgs(`get "a\\"b" c\\ d ''`), ["get", 'a"b', "c d", ""]);
});

test("shell syntax stays literal: no pipes, substitution or chaining", () => {
  assert.deepEqual(splitArgs("logs x | grep err; rm -rf / && $(whoami) > f"), ["logs", "x", "|", "grep", "err;", "rm", "-rf", "/", "&&", "$(whoami)", ">", "f"]);
});

test("an unterminated quote is an error", () => {
  assert.throws(() => splitArgs(`get pods -l 'app=x`), /unterminated ' quote/);
});
