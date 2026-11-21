// The simulator's alert rules: the symptoms an on-call engineer gets paged
// for, evaluated over samples of one namespace. Pure, so the timings and the
// texts are unit-tested without a cluster (service/tests/alerts.test.ts).
//
// Rules name symptoms only (pods not ready, requests failing), never a cause
// such as OOMKilled: the alert is where the investigator starts, not its
// answer. A rule's summary is byte-identical to the scenario's alert.txt, and
// make verify-alerts checks that against a live cluster.
//
// Timings are compressed so a scenario pages within a minute. Real rules
// usually wait 5 to 15 minutes before they page.
import { createHash } from "node:crypto";

export type Workload = { kind: "Deployment" | "StatefulSet"; name: string; desired: number; ready: number };

/** One pod's counters from GET /metrics: responses served since it started, by status code. */
export type Scrape = { pod: string; responses: Record<string, number> };

export type Sample = {
  /** Milliseconds since the epoch. */
  at: number;
  namespace: string;
  workloads: Workload[];
  /** Per user-facing service, one entry per pod that answered the scrape. */
  scrapes: Record<string, Scrape[]>;
};

export type Condition = { labels: Record<string, string>; summary: string };

export type Rule = {
  name: string;
  /** How long a condition must hold before its alert fires. */
  forMs: number;
  /** The conditions that hold at the newest sample. History is oldest first and ends with it. */
  evaluate(history: readonly Sample[]): Condition[];
};

/** The alert fields of an Alertmanager webhook notification. */
export type Alert = {
  status: "firing" | "resolved";
  labels: Record<string, string>;
  annotations: { summary: string };
  startsAt: string;
  endsAt: string;
  fingerprint: string;
};

/** Alertmanager's endsAt for an alert that is still firing. */
export const STILL_FIRING = "0001-01-01T00:00:00Z";

export const workloadNotReady: Rule = {
  name: "WorkloadNotReady",
  forMs: 30_000,
  evaluate(history) {
    const s = history.at(-1);
    if (!s) return [];
    return s.workloads
      .filter((w) => w.desired > 0 && w.ready < w.desired)
      .map((w) => ({
        labels: { alertname: "WorkloadNotReady", namespace: s.namespace, kind: w.kind, workload: w.name, severity: "page" },
        summary: `${w.name} in namespace ${s.namespace} has ${w.ready}/${w.desired} ready pods`,
      }));
  },
};

/** The error share is measured over this window... */
export const ERROR_WINDOW_MS = 60_000;
/** ...once a pod has been scraped for at least this long in it. */
export const MIN_SPAN_MS = 30_000;
/** Fewer requests than this in the window say nothing about the error share. */
export const MIN_REQUESTS = 10;

export const highErrorRate: Rule = {
  name: "HighErrorRate",
  forMs: 30_000,
  evaluate(history) {
    const last = history.at(-1);
    if (!last) return [];
    const window = history.filter((s) => s.at >= last.at - ERROR_WINDOW_MS);
    const out: Condition[] = [];
    for (const service of Object.keys(last.scrapes).sort()) {
      const served = increases(window, service);
      const total = sum(Object.values(served));
      if (total < MIN_REQUESTS) continue;
      const errors = Object.entries(served).filter(([code, n]) => code.startsWith("5") && n > 0);
      if (2 * sum(errors.map(([, n]) => n)) <= total) continue;
      // Name the most common error code; the lower code wins a tie, so the text is stable.
      const [code] = errors.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]!;
      out.push({
        labels: { alertname: "HighErrorRate", namespace: last.namespace, service, severity: "page" },
        summary: `${service} in namespace ${last.namespace}: more than half of requests fail with HTTP ${code}`,
      });
    }
    return out;
  },
};

export const RULES: readonly Rule[] = [workloadNotReady, highErrorRate];

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

/**
 * Responses a service served during the window, by status code, summed over
 * its pods: the growth of each counter from one sample to the next. A counter
 * that went down means the container restarted, so all of its new value
 * counts (Prometheus' increase() does the same). A pod scraped for less than
 * MIN_SPAN_MS of the window doesn't count yet.
 */
function increases(window: readonly Sample[], service: string): Record<string, number> {
  const last = window.at(-1);
  const out: Record<string, number> = {};
  if (!last) return out;
  for (const { pod } of last.scrapes[service] ?? []) {
    const series = window.flatMap((s) => {
      const scrape = s.scrapes[service]?.find((p) => p.pod === pod);
      return scrape ? [{ at: s.at, responses: scrape.responses }] : [];
    });
    if (last.at - series[0]!.at < MIN_SPAN_MS) continue;
    for (let i = 1; i < series.length; i++) {
      const before = series[i - 1]!.responses;
      for (const [code, n] of Object.entries(series[i]!.responses)) {
        const prev = before[code] ?? 0;
        out[code] = (out[code] ?? 0) + (n >= prev ? n - prev : n);
      }
    }
  }
  return out;
}

/** A stable id for an alert, from its labels. */
export function fingerprint(labels: Record<string, string>): string {
  const sorted = Object.keys(labels)
    .sort()
    .map((k) => [k, labels[k]]);
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex").slice(0, 16);
}

type Active = { condition: Condition; firedAt: number | null; activeAt: number };

/**
 * Prometheus-style alert states. A condition that starts holding is pending;
 * once it has held for the rule's `forMs` it fires; when it stops holding a
 * firing alert resolves and a pending one is dropped. One missed sample does
 * not reset anything, but one sample where the condition is false does.
 */
export class Engine {
  private history: Sample[] = [];
  private readonly active = new Map<string, Active>();
  private readonly rules: readonly Rule[];
  /** Samples kept for the rules: at least the longest window. */
  private readonly keepMs: number;

  constructor(rules: readonly Rule[] = RULES, keepMs = 2 * ERROR_WINDOW_MS) {
    this.rules = rules;
    this.keepMs = keepMs;
  }

  /** Evaluate every rule at this sample. Returns the alerts that fired or resolved at it. */
  step(sample: Sample): Alert[] {
    this.history.push(sample);
    this.history = this.history.filter((s) => s.at >= sample.at - this.keepMs);
    const out: Alert[] = [];
    const holding = new Set<string>();
    for (const rule of this.rules) {
      for (const condition of rule.evaluate(this.history)) {
        const fp = fingerprint(condition.labels);
        holding.add(fp);
        const a = this.active.get(fp) ?? { condition, firedAt: null, activeAt: sample.at };
        a.condition = condition;
        this.active.set(fp, a);
        if (a.firedAt === null && sample.at - a.activeAt >= rule.forMs) {
          a.firedAt = sample.at;
          out.push(toAlert("firing", fp, a, sample.at));
        }
      }
    }
    for (const [fp, a] of this.active) {
      if (holding.has(fp)) continue;
      this.active.delete(fp);
      if (a.firedAt !== null) out.push(toAlert("resolved", fp, a, sample.at));
    }
    return out;
  }

  /** Alerts firing now, with their current summaries. */
  firing(): Alert[] {
    const now = this.history.at(-1)?.at ?? 0;
    return [...this.active].filter(([, a]) => a.firedAt !== null).map(([fp, a]) => toAlert("firing", fp, a, now));
  }
}

function toAlert(status: Alert["status"], fp: string, a: Active, now: number): Alert {
  return {
    status,
    labels: { ...a.condition.labels },
    annotations: { summary: a.condition.summary },
    startsAt: new Date(a.firedAt ?? now).toISOString(),
    endsAt: status === "firing" ? STILL_FIRING : new Date(now).toISOString(),
    fingerprint: fp,
  };
}

/** Workloads from `kubectl get deployments,statefulsets -o json`. */
export function workloadsFrom(items: readonly any[]): Workload[] {
  return items
    .filter((i) => i?.kind === "Deployment" || i?.kind === "StatefulSet")
    .map((i) => ({
      kind: i.kind,
      name: String(i.metadata?.name ?? ""),
      desired: Number(i.spec?.replicas ?? 1),
      ready: Number(i.status?.readyReplicas ?? 0),
    }));
}

/** Response counts by status code from the app's GET /metrics. */
export function parseResponses(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const m = /^http_requests_total\{code="(\d{3})"\} (\d+)$/.exec(line.trim());
    if (m) out[m[1]!] = Number(m[2]);
  }
  return out;
}
