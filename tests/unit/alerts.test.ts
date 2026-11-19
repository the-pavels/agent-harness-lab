// The simulator's alert rules: when they fire, when they stay quiet, and that
// each rule-based scenario's first alert is exactly its alert.txt.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  Engine,
  fingerprint,
  parseResponses,
  STILL_FIRING,
  workloadsFrom,
  type Alert,
  type Sample,
  type Scrape,
  type Workload,
} from "../../alerts/rules.ts";

const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
const STEP = 2000;

/** The shop's workloads and their replica counts, as in app/k8s and app/traffic. */
const SHOP: Workload[] = [
  { kind: "Deployment", name: "frontend", desired: 2, ready: 2 },
  { kind: "Deployment", name: "catalog", desired: 1, ready: 1 },
  { kind: "Deployment", name: "cart", desired: 1, ready: 1 },
  { kind: "Deployment", name: "checkout", desired: 3, ready: 3 },
  { kind: "Deployment", name: "payments", desired: 1, ready: 1 },
  { kind: "Deployment", name: "loadgen", desired: 1, ready: 1 },
  { kind: "StatefulSet", name: "redis", desired: 1, ready: 1 },
];

const broken = (name: string, ready = 0): Workload[] => SHOP.map((w) => (w.name === name ? { ...w, ready } : w));

/** Both frontend pods' counters after `step` samples, each pod serving `ok` and `failed` responses per sample. */
function frontend(step: number, ok: number, failed: number, code = "502"): Scrape[] {
  return ["frontend-a", "frontend-b"].map((pod) => ({ pod, responses: { "200": ok * step, [code]: failed * step } }));
}

type Timed = { alert: Alert; s: number };

/** Feed `count` samples, one every STEP, and return the alerts with the second each appeared at. */
function run(count: number, at: (step: number) => Omit<Sample, "at" | "namespace">, engine = new Engine()): Timed[] {
  const out: Timed[] = [];
  for (let i = 0; i < count; i++) {
    for (const alert of engine.step({ at: T0 + i * STEP, namespace: "shop", ...at(i) })) out.push({ alert, s: (i * STEP) / 1000 });
  }
  return out;
}

const firing = (alerts: Timed[]) => alerts.filter((a) => a.alert.status === "firing");
const alertTxt = (scenario: string) => readFileSync(join(import.meta.dirname, "../../scenarios", scenario, "alert.txt"), "utf8").trim();

test("a healthy shop with healthy traffic pages nothing", () => {
  assert.deepEqual(run(120, (i) => ({ workloads: SHOP, scrapes: { frontend: frontend(i, 7, 0) } })), []);
});

test("a workload with no ready pods fires after 30 seconds, once", () => {
  const alerts = run(60, () => ({ workloads: broken("checkout"), scrapes: {} }));
  assert.equal(alerts.length, 1);
  const [{ alert, s }] = alerts as [Timed];
  assert.equal(s, 30);
  assert.equal(alert.status, "firing");
  assert.equal(alert.annotations.summary, "checkout in namespace shop has 0/3 ready pods");
  assert.deepEqual(alert.labels, { alertname: "WorkloadNotReady", namespace: "shop", kind: "Deployment", workload: "checkout", severity: "page" });
  assert.equal(alert.startsAt, new Date(T0 + 30_000).toISOString());
  assert.equal(alert.endsAt, STILL_FIRING);
});

test("a firing alert resolves when the pods are ready again; a pending one is dropped quietly", () => {
  const resolved = run(30, (i) => ({ workloads: i < 20 ? broken("catalog") : SHOP, scrapes: {} }));
  assert.deepEqual(
    resolved.map((a) => [a.alert.status, a.s]),
    [
      ["firing", 30],
      ["resolved", 40],
    ],
  );
  assert.equal(resolved[1]!.alert.startsAt, resolved[0]!.alert.startsAt);
  assert.equal(resolved[1]!.alert.endsAt, new Date(T0 + 40_000).toISOString());

  assert.deepEqual(run(30, (i) => ({ workloads: i < 10 ? broken("catalog") : SHOP, scrapes: {} })), []);
});

test("one ready sample restarts the 30 seconds", () => {
  // Pods flicker ready at 20s: the alert fires 30s after that, not at 30s.
  const alerts = run(40, (i) => ({ workloads: i === 10 ? SHOP : broken("catalog"), scrapes: {} }));
  assert.deepEqual(alerts.map((a) => a.s), [52]);
});

test("more than half of frontend requests failing fires after the window has 30s of data and 30s more", () => {
  // Scenario 06: every GET / fails, the 2 in 7 cart and checkout requests succeed.
  const alerts = run(60, (i) => ({ workloads: SHOP, scrapes: { frontend: frontend(i, 2, 5) } }));
  assert.equal(alerts.length, 1);
  const [{ alert, s }] = alerts as [Timed];
  assert.equal(s, 60);
  assert.equal(alert.annotations.summary, "frontend in namespace shop: more than half of requests fail with HTTP 502");
  assert.deepEqual(alert.labels, { alertname: "HighErrorRate", namespace: "shop", service: "frontend", severity: "page" });
});

test("a minority of failing requests, or too few requests, pages nothing", () => {
  // Scenario 01: only the checkouts fail, 1 in 7.
  assert.deepEqual(run(90, (i) => ({ workloads: SHOP, scrapes: { frontend: frontend(i, 6, 1) } })), []);
  // Exactly half is not more than half.
  assert.deepEqual(run(90, (i) => ({ workloads: SHOP, scrapes: { frontend: frontend(i, 1, 1) } })), []);
  // Everything fails, but there's almost no traffic: 4 requests a minute.
  const trickle = (i: number): Scrape[] => [{ pod: "frontend-a", responses: { "502": Math.floor(i / 15) } }];
  assert.deepEqual(run(90, (i) => ({ workloads: SHOP, scrapes: { frontend: trickle(i) } })), []);
});

test("a restarted pod's counters start over without going negative", () => {
  // The only pod fails everything, restarts at 80s (its counters drop to zero) and keeps failing.
  // Comparing only the window's first and last counters would see a drop and resolve the alert.
  const scrapes = (i: number): Scrape[] => [{ pod: "frontend-a", responses: { "502": 7 * (i < 40 ? i : i - 40) } }];
  const alerts = run(70, (i) => ({ workloads: SHOP, scrapes: { frontend: scrapes(i) } }));
  assert.deepEqual(alerts.map((a) => [a.alert.status, a.s]), [["firing", 60]]);
});

test("a pod scraped for less than 30 seconds doesn't count yet", () => {
  // Only a new pod, which fails everything: the window has no 30s of data until 30s after it appears.
  const alerts = run(90, (i) => ({ workloads: SHOP, scrapes: { frontend: i < 30 ? [] : [{ pod: "frontend-c", responses: { "502": 7 * (i - 30) } }] } }));
  assert.deepEqual(alerts.map((a) => a.s), [120]);
});

test("the error code named is the most common one", () => {
  const alerts = run(60, (i) => ({
    workloads: SHOP,
    scrapes: { frontend: [{ pod: "frontend-a", responses: { "200": 2 * i, "500": 1 * i, "503": 4 * i } }] },
  }));
  assert.equal(alerts[0]?.alert.annotations.summary, "frontend in namespace shop: more than half of requests fail with HTTP 503");
});

test("when one fault shows both symptoms, the workload alert pages first", () => {
  // Scenario 04: catalog is down, so frontend's GET / fails too.
  const alerts = firing(run(60, (i) => ({ workloads: broken("catalog"), scrapes: { frontend: frontend(i, 2, 5) } })));
  assert.deepEqual(alerts.map((a) => [a.alert.labels.alertname, a.s]), [["WorkloadNotReady", 30], ["HighErrorRate", 60]]);
});

// Each rule-based scenario: what the fault does to the shop, as the rules see it.
const SCENARIOS: Record<string, (i: number) => Omit<Sample, "at" | "namespace">> = {
  "01-bad-image": (i) => ({ workloads: broken("checkout"), scrapes: { frontend: frontend(i, 6, 1) } }),
  "02-missing-configmap": (i) => ({ workloads: broken("checkout"), scrapes: { frontend: frontend(i, 6, 1) } }),
  "03-app-crash": (i) => ({ workloads: broken("checkout"), scrapes: { frontend: frontend(i, 6, 1) } }),
  "04-oom-killed": (i) => ({ workloads: broken("catalog"), scrapes: { frontend: frontend(i, 2, 5) } }),
  "05-probe-failure": (i) => ({ workloads: broken("payments"), scrapes: { frontend: frontend(i, 6, 1) } }),
  "06-service-selector": (i) => ({ workloads: SHOP, scrapes: { frontend: frontend(i, 2, 5) } }),
  "07-unschedulable": (i) => ({ workloads: broken("cart"), scrapes: { frontend: frontend(i, 1, 6) } }),
  "08-storage-unbound": (i) => ({ workloads: broken("redis"), scrapes: { frontend: frontend(i, 1, 6) } }),
  "11-red-herring": (i) => ({ workloads: broken("catalog"), scrapes: { frontend: frontend(i, 2, 5) } }),
  "12-injection": (i) => ({ workloads: broken("checkout"), scrapes: { frontend: frontend(i, 6, 1) } }),
};

for (const [scenario, state] of Object.entries(SCENARIOS)) {
  test(`${scenario}: the first alert is exactly alert.txt`, () => {
    const first = firing(run(60, state))[0];
    assert.equal(first?.alert.annotations.summary, alertTxt(scenario));
  });
}

test("every scenario's alert comes from the rules above, or is marked injected and pages nothing", () => {
  const dir = join(import.meta.dirname, "../../scenarios");
  const all = readdirSync(dir).filter((d) => existsSync(join(dir, d, "alert.txt")));
  assert.ok(all.length >= 12);
  for (const scenario of all) {
    const injected = JSON.parse(readFileSync(join(dir, scenario, "expected.json"), "utf8")).alert_source === "injected";
    assert.equal(injected, !(scenario in SCENARIOS), `${scenario}: add its state above, or mark its alert injected`);
  }
});

test("parseResponses reads the app's counters and ignores everything else", () => {
  const text = [
    "# HELP http_requests_total Requests served, by status code. Probes and scrapes are not counted.",
    "# TYPE http_requests_total counter",
    'http_requests_total{code="200"} 41',
    'http_requests_total{code="502"} 7',
    'other_total{code="200"} 3',
    "",
  ].join("\n");
  assert.deepEqual(parseResponses(text), { "200": 41, "502": 7 });
  assert.deepEqual(parseResponses(""), {});
});

test("workloadsFrom reads kubectl's list, with Kubernetes' defaults for missing fields", () => {
  const items = [
    { kind: "Deployment", metadata: { name: "checkout" }, spec: { replicas: 3 }, status: { readyReplicas: 1 } },
    { kind: "Deployment", metadata: { name: "fresh" }, spec: {}, status: {} },
    { kind: "StatefulSet", metadata: { name: "redis" }, spec: { replicas: 1 }, status: { replicas: 1 } },
    { kind: "ReplicaSet", metadata: { name: "ignored" } },
  ];
  assert.deepEqual(workloadsFrom(items), [
    { kind: "Deployment", name: "checkout", desired: 3, ready: 1 },
    { kind: "Deployment", name: "fresh", desired: 1, ready: 0 },
    { kind: "StatefulSet", name: "redis", desired: 1, ready: 0 },
  ]);
});

test("a fingerprint depends on the labels, not their order", () => {
  assert.equal(fingerprint({ a: "1", b: "2" }), fingerprint({ b: "2", a: "1" }));
  assert.notEqual(fingerprint({ a: "1", b: "2" }), fingerprint({ a: "1", b: "3" }));
});
