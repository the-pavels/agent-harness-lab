// Samples of the shop as the alert rules see it, shared by the rule tests here
// and the lab's check that each scenario pages with its alert.txt.
import { Engine, type Alert, type Sample, type Scrape, type Workload } from "../alerts/rules.ts";

export const T0 = Date.UTC(2026, 10, 19, 12, 0, 0);
export const STEP = 2000;

/** The shop's workloads and their replica counts, as in service/app/k8s and service/app/traffic. */
export const SHOP: Workload[] = [
  { kind: "Deployment", name: "frontend", desired: 2, ready: 2 },
  { kind: "Deployment", name: "catalog", desired: 1, ready: 1 },
  { kind: "Deployment", name: "cart", desired: 1, ready: 1 },
  { kind: "Deployment", name: "checkout", desired: 3, ready: 3 },
  { kind: "Deployment", name: "payments", desired: 1, ready: 1 },
  { kind: "Deployment", name: "loadgen", desired: 1, ready: 1 },
  { kind: "StatefulSet", name: "redis", desired: 1, ready: 1 },
];

export const broken = (name: string, ready = 0): Workload[] => SHOP.map((w) => (w.name === name ? { ...w, ready } : w));

/** Both frontend pods' counters after `step` samples, each pod serving `ok` and `failed` responses per sample. */
export function frontend(step: number, ok: number, failed: number, code = "502"): Scrape[] {
  return ["frontend-a", "frontend-b"].map((pod) => ({ pod, responses: { "200": ok * step, [code]: failed * step } }));
}

export type Timed = { alert: Alert; s: number };

/** Feed `count` samples, one every STEP, and return the alerts with the second each appeared at. */
export function run(count: number, at: (step: number) => Omit<Sample, "at" | "namespace">, engine = new Engine()): Timed[] {
  const out: Timed[] = [];
  for (let i = 0; i < count; i++) {
    for (const alert of engine.step({ at: T0 + i * STEP, namespace: "shop", ...at(i) })) out.push({ alert, s: (i * STEP) / 1000 });
  }
  return out;
}

export const firing = (alerts: Timed[]) => alerts.filter((a) => a.alert.status === "firing");
