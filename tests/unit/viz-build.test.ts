// The page backend's model for raw API data: captured cluster states plus
// hand-made edge cases. The expected files were produced by the original
// Python implementation, so the port is checked against its behaviour.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { build, type Raw } from "../../viz/build.ts";

const DIR = join(import.meta.dirname, "../fixtures/viz");
const load = (file: string) => JSON.parse(readFileSync(join(DIR, file), "utf8"));
const states = readdirSync(DIR).filter((f) => f.endsWith(".json") && !f.endsWith(".expected.json"));

for (const file of states) {
  test(`build() matches the expected model: ${file.replace(".json", "")}`, () => {
    const expected = load(file.replace(".json", ".expected.json"));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(build(load(file) as Raw))), expected);
  });
}

test("there are fixtures to check", () => {
  assert.ok(states.length >= 1);
});
