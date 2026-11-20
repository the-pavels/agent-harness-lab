// Credential redaction in the full harness's tool output (harness/redact.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { redact } from "../../harness/redact.ts";

test("a password in a URL is replaced and the host stays visible", () => {
  assert.equal(redact("      REDIS_URL:  redis://cart:Rz7Kq2Lm9Tx4@redis-primary:6379/0"), "      REDIS_URL:  redis://cart:[redacted]@redis-primary:6379/0");
  assert.equal(redact("postgres://:hunter2@db:5432/shop and https://u:p4ss@x.test/"), "postgres://:[redacted]@db:5432/shop and https://u:[redacted]@x.test/");
  assert.equal(redact('{"REDIS_URL":"redis://cart:Rz7Kq2Lm9Tx4@redis-primary:6379/0"}'), '{"REDIS_URL":"redis://cart:[redacted]@redis-primary:6379/0"}');
});

test("a setting named like a secret has its value replaced", () => {
  assert.equal(redact("DB_PASSWORD=hunter2"), "DB_PASSWORD=[redacted]");
  assert.equal(redact("      API_TOKEN:        abc 123"), "      API_TOKEN:        [redacted]");
  assert.equal(redact('{"STRIPE_SECRET_KEY":"sk_live_x","PORT":"8080"}'), '{"STRIPE_SECRET_KEY":"[redacted]","PORT":"8080"}');
  assert.equal(redact("  password: s3cret"), "  password: [redacted]");
});

test("kubectl describe configmap's layout: the value lines after the key are replaced", () => {
  const before = "Data\n====\nDB_PASSWORD:\n----\nhunter2\n\nPORT:\n----\n8080\n";
  assert.equal(redact(before), "Data\n====\nDB_PASSWORD:\n----\n[redacted]\n\nPORT:\n----\n8080\n");
});

test("ordinary output is left alone", () => {
  const lines = [
    "redis://redis:6379/0",
    "GET http://catalog/products failed: Connection refused",
    "    TokenExpirationSeconds:  3607",
    "    secretName: db-creds",
    "      SERVICE:    cart",
    "kube-api-access-x7k2p:",
    "Environment Variables from:",
    "2026-11-20T09:06:46Z ERROR cart: GET /cart: redis redis-primary:6379 failed: Name does not resolve",
  ];
  for (const l of lines) assert.equal(redact(l), l);
});

test("redacting twice changes nothing more", () => {
  const once = redact("REDIS_URL=redis://cart:Rz7Kq2Lm9Tx4@redis-primary:6379/0\nDB_PASSWORD=hunter2");
  assert.equal(redact(once), once);
  assert.doesNotMatch(once, /Rz7Kq2Lm9Tx4|hunter2/);
});
