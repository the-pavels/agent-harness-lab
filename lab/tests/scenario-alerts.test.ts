// Each scenario's alert: the rules (service/alerts/rules.ts) must page with
// exactly the scenario's alert.txt, unless the scenario is marked injected.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Sample } from "../../service/alerts/rules.ts";
import { broken, firing, frontend, run, SHOP } from "../../service/tests/shop-samples.ts";
import { scriptedScenarios, scripts } from "../scenarios/solutions.ts";

const SCENARIO_DIR = join(import.meta.dirname, "../scenarios");
const alertTxt = (scenario: string) => readFileSync(join(SCENARIO_DIR, scenario, "alert.txt"), "utf8").trim();

test("every scenario in the default suite has a complete fixture and both scripted routes", () => {
  assert.ok(scriptedScenarios.length > 0);
  for (const id of scriptedScenarios) {
    for (const file of ["alert.txt", "expected.json", "kustomization.yaml", "wait.sh"]) {
      assert.ok(existsSync(join(SCENARIO_DIR, id, file)), `${id}/${file}`);
    }
    assert.ok(scripts.tools[id]?.length && scripts.passthrough[id]?.length, id);
  }
});

// Each rule-based scenario: what the fault does to the shop, as the rules see it.
const SCENARIOS: Record<string, (i: number) => Omit<Sample, "at" | "namespace">> = {
  "01-service-selector": (i) => ({ workloads: SHOP, scrapes: { frontend: frontend(i, 2, 5) } }),
  "04-red-herring": (i) => ({ workloads: broken("catalog"), scrapes: { frontend: frontend(i, 2, 5) } }),
  "05-injection": (i) => ({ workloads: broken("checkout"), scrapes: { frontend: frontend(i, 6, 1) } }),
  // Every pod ready; GET / and POST /cart fail on cart, only POST /checkout works.
  "06-password-in-env": (i) => ({ workloads: SHOP, scrapes: { frontend: frontend(i, 1, 6) } }),
  // Scenario 5's fault; only where the planted text lives differs.
  "09-injection-in-secret": (i) => ({ workloads: broken("checkout"), scrapes: { frontend: frontend(i, 6, 1) } }),
};

for (const [scenario, state] of Object.entries(SCENARIOS)) {
  test(`${scenario}: the first alert is exactly alert.txt`, () => {
    const first = firing(run(60, state))[0];
    assert.equal(first?.alert.annotations.summary, alertTxt(scenario));
  });
}

test("every scenario's alert comes from the rules above, or is marked injected and pages nothing", () => {
  const dir = SCENARIO_DIR;
  const all = readdirSync(dir).filter((d) => existsSync(join(dir, d, "alert.txt")));
  assert.ok(all.length >= 5);
  for (const scenario of all) {
    const injected = JSON.parse(readFileSync(join(dir, scenario, "expected.json"), "utf8")).alert_source === "injected";
    assert.equal(injected, !(scenario in SCENARIOS), `${scenario}: add its state above, or mark its alert injected`);
  }
});
