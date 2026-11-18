// Turns raw Kubernetes API lists into the page's model: workloads, edges and
// Warning events. Pure, so it can be tested against captured cluster states.
//
// Graph edges come from the `shop.test/depends-on` annotation on each workload.
// An edge's colour is the number of ready endpoints behind the target's
// Service, which is what a caller using http://<target> actually reaches.

// The API objects are only partly typed: just the fields read here.
type Labels = Record<string, string>;
type Meta = { name: string; labels?: Labels; annotations?: Record<string, string>; deletionTimestamp?: string; creationTimestamp?: string };
type ContainerState = { waiting?: { reason?: string; message?: string }; terminated?: { reason?: string; exitCode?: number } };
type ContainerStatus = { restartCount?: number; state?: ContainerState; lastState?: ContainerState };
type Condition = { type: string; status?: string; reason?: string; message?: string };
type Pod = {
  metadata: Meta;
  spec: { nodeName?: string };
  status?: { phase?: string; reason?: string; message?: string; conditions?: Condition[]; containerStatuses?: ContainerStatus[] | null };
};
type PodTemplate = { metadata: { labels?: Labels }; spec: { containers: { image: string }[]; volumes?: { persistentVolumeClaim?: { claimName: string } }[] } };
type Workload = {
  metadata: Meta;
  spec: { replicas?: number; selector: { matchLabels?: Labels }; template: PodTemplate; volumeClaimTemplates?: { metadata: { name: string } }[] };
};
type ServiceObj = { metadata: Meta; spec: { selector?: Labels | null; ports?: { port?: number }[] } };
type Slice = { metadata: Meta; endpoints?: { addresses?: string[]; conditions?: { ready?: boolean } }[] | null };
type Pvc = { metadata: Meta; spec: { storageClassName?: string }; status?: { phase?: string } };
type EventObj = {
  metadata: Meta;
  type?: string;
  reason?: string;
  message?: string;
  count?: number;
  series?: { count?: number } | null;
  lastTimestamp?: string | null;
  eventTime?: string | null;
  involvedObject?: { kind?: string; name?: string };
};

export type Raw = {
  deployments: Workload[];
  statefulsets: Workload[];
  pods: Pod[];
  services: ServiceObj[];
  slices: Slice[];
  pvcs: Pvc[];
  events: EventObj[];
};

export type Health = "ok" | "unknown" | "warn" | "bad";
const SEVERITY: Record<Health, number> = { ok: 0, unknown: 1, warn: 2, bad: 3 };
const TRANSIENT = new Set(["ContainerCreating", "PodInitializing"]);
export const DEPENDS_ON = "shop.test/depends-on";

export type PodView = {
  name: string;
  node: string | null;
  ready: boolean;
  restarts: number;
  state: Health;
  reason: string;
  message: string;
  last_exit: string | null;
};
export type ServiceView = { name: string; ports: (number | null)[]; selector: Labels; selects_workload: boolean; ready_endpoints: number };
export type ClaimView = { name: string; phase: string; storage_class: string | null };
export type WorkloadView = {
  name: string;
  kind: string;
  desired: number;
  ready: number;
  health: Health;
  reason: string;
  depends_on: string[];
  images: string[];
  pods: PodView[];
  services: ServiceView[];
  claims: ClaimView[];
};
export type EdgeView = { from: string; to: string; state: "ok" | "bad"; label: string };
export type EventView = { time: string | null; kind: string | null; object: string | null; reason: string | null; message: string; count: number; workload: string | null };
export type Model = { workloads: WorkloadView[]; edges: EdgeView[]; events: EventView[] };

/** Code-point order, the same in every locale (not localeCompare). */
const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function matches(selector: Labels, labels: Labels): boolean {
  const keys = Object.keys(selector); // an empty selector selects nothing here
  return keys.length > 0 && keys.every((k) => labels[k] === selector[k]);
}

export function podView(p: Pod): PodView {
  const meta = p.metadata;
  const status = p.status ?? {};
  const containers = status.containerStatuses ?? [];
  const conditions = new Map((status.conditions ?? []).map((c) => [c.type, c]));
  const view: PodView = {
    name: meta.name,
    node: p.spec.nodeName ?? null,
    ready: conditions.get("Ready")?.status === "True",
    restarts: containers.reduce((n, c) => n + (c.restartCount ?? 0), 0),
    state: "ok",
    reason: "Running",
    message: "",
    last_exit: null,
  };
  for (const c of containers) {
    const last = c.lastState?.terminated;
    if (last) view.last_exit = `${last.reason ?? "Error"} (exit ${last.exitCode ?? "None"})`;
  }

  const waiting = containers.find((c) => c.state?.waiting)?.state?.waiting;
  const scheduled = conditions.get("PodScheduled");
  const phase = status.phase ?? "Unknown";
  if (meta.deletionTimestamp) {
    Object.assign(view, { state: "unknown", reason: "Terminating" });
  } else if (waiting) {
    const reason = waiting.reason ?? "Waiting";
    Object.assign(view, { state: TRANSIENT.has(reason) ? "warn" : "bad", reason, message: waiting.message ?? "" });
  } else if (scheduled?.status === "False") {
    Object.assign(view, { state: "bad", reason: scheduled.reason || "Unschedulable", message: scheduled.message ?? "" });
  } else if (phase === "Failed") {
    Object.assign(view, { state: "bad", reason: status.reason || "Failed", message: status.message ?? "" });
  } else if (phase !== "Running") {
    Object.assign(view, { state: "warn", reason: phase });
  } else if (!view.ready) {
    Object.assign(view, { state: "warn", reason: "NotReady", message: conditions.get("Ready")?.message ?? "" });
  } else if (view.restarts) {
    Object.assign(view, { state: "warn", reason: `Restarted ${view.restarts}x` });
  }
  return view;
}

/** Health and reason for one workload. */
export function summarize(desired: number, ready: number, pods: PodView[], services: ServiceView[], claims: ClaimView[]): [Health, string] {
  if (desired === 0) return ["unknown", "scaled to 0"];
  const problems: [Health, string][] = [];
  for (const c of claims) {
    if (c.phase !== "Bound") problems.push(["bad", `PVC ${c.name} is ${c.phase}`]);
  }
  // The first of the worst pods, in name order.
  const worst = pods.reduce<PodView | null>((w, p) => (w === null || SEVERITY[p.state] > SEVERITY[w.state] ? p : w), null);
  if (worst && worst.state !== "ok") {
    let text = worst.reason;
    if (worst.last_exit && worst.state === "bad") text += `, last exit ${worst.last_exit}`;
    // A failing pod is an outage only if nothing else is serving (for
    // example a stuck rollout next to healthy old pods is "degraded").
    const severity: Health = worst.state === "bad" && ready ? "warn" : worst.state;
    problems.push([severity, text]);
  }
  const podProblem = problems.length > 0;
  for (const s of services) {
    if (!s.selects_workload) {
      problems.push(["bad", `Service ${s.name} selects none of its pods`]);
    } else if (s.ready_endpoints === 0) {
      // A consequence when pods are failing (the card's Service row
      // shows it); the cause only when the pods look fine.
      problems.push(["bad", podProblem ? "no ready endpoints" : `Service ${s.name} has no ready endpoints`]);
    }
  }
  if (ready < desired && problems.length === 0) problems.push([ready ? "warn" : "bad", `${ready}/${desired} pods ready`]);
  if (problems.length === 0) return ["ok", "healthy"];
  const severity = Math.max(...problems.map(([h]) => SEVERITY[h]));
  const health = (Object.keys(SEVERITY) as Health[]).find((h) => SEVERITY[h] === severity)!;
  const reasons = problems.map(([, text]) => text).filter((t) => t !== "no ready endpoints");
  return [health, reasons.slice(0, 2).join("; ") || "no ready endpoints"];
}

function workloadView(obj: Workload, kind: string, raw: Raw, readyEndpoints: Map<string, number>): WorkloadView {
  const { metadata: meta, spec } = obj;
  const name = meta.name;
  const template = spec.template;
  const templateLabels = template.metadata.labels ?? {};
  const selector = spec.selector.matchLabels ?? {};
  const pods = raw.pods
    .filter((p) => matches(selector, p.metadata.labels ?? {}))
    .map(podView)
    .sort((a, b) => byString(a.name, b.name));
  const desired = spec.replicas ?? 1;
  const ready = pods.filter((p) => p.ready).length;

  // A Service belongs to the workload if its selector matches the pod
  // template, or if it has the workload's name (so a selector typo still
  // shows up on the right card, flagged).
  const services: ServiceView[] = [];
  for (const s of raw.services) {
    const svcName = s.metadata.name;
    const svcSelector = s.spec.selector ?? {};
    const selects = matches(svcSelector, templateLabels);
    if (selects || svcName === name) {
      services.push({
        name: svcName,
        ports: (s.spec.ports ?? []).map((p) => p.port ?? null),
        selector: svcSelector,
        selects_workload: selects,
        ready_endpoints: readyEndpoints.get(svcName) ?? 0,
      });
    }
  }

  const claimNames = new Set((template.spec.volumes ?? []).flatMap((v) => (v.persistentVolumeClaim ? [v.persistentVolumeClaim.claimName] : [])));
  const prefixes = (spec.volumeClaimTemplates ?? []).map((t) => `${t.metadata.name}-${name}-`);
  const claims: ClaimView[] = raw.pvcs
    .filter((c) => claimNames.has(c.metadata.name) || prefixes.some((p) => c.metadata.name.startsWith(p)))
    .map((c) => ({ name: c.metadata.name, phase: c.status?.phase ?? "Unknown", storage_class: c.spec.storageClassName ?? null }));

  const [health, reason] = summarize(desired, ready, pods, services, claims);
  const depends = meta.annotations?.[DEPENDS_ON] ?? "";
  return {
    name,
    kind,
    desired,
    ready,
    health,
    reason,
    depends_on: depends.split(",").map((d) => d.trim()).filter(Boolean),
    images: template.spec.containers.map((c) => c.image),
    pods,
    services,
    claims,
  };
}

/** Best-effort: which workload an event's object belongs to (pod, ReplicaSet, PVC...). */
export function ownerOf(objectName: string, workloadNames: string[]): string | null {
  let best: string | null = null;
  for (const n of workloadNames) {
    if (objectName === n || objectName.startsWith(`${n}-`) || objectName.includes(`-${n}-`)) {
      if (best === null || n.length > best.length) best = n;
    }
  }
  return best;
}

export function build(raw: Raw): Model {
  const readyEndpoints = new Map<string, number>();
  for (const s of raw.slices) {
    const svc = s.metadata.labels?.["kubernetes.io/service-name"];
    if (!svc) continue;
    const n = (s.endpoints ?? []).filter((ep) => ep.conditions?.ready !== false).reduce((sum, ep) => sum + (ep.addresses ?? []).length, 0);
    readyEndpoints.set(svc, (readyEndpoints.get(svc) ?? 0) + n);
  }

  const workloads = [
    ...raw.deployments.map((obj) => workloadView(obj, "Deployment", raw, readyEndpoints)),
    ...raw.statefulsets.map((obj) => workloadView(obj, "StatefulSet", raw, readyEndpoints)),
  ].sort((a, b) => byString(a.name, b.name));
  const serviceNames = new Set(raw.services.map((s) => s.metadata.name));

  const edges: EdgeView[] = [];
  for (const w of workloads) {
    for (const target of w.depends_on) {
      if (!serviceNames.has(target)) {
        edges.push({ from: w.name, to: target, state: "bad", label: `no Service ${target}` });
        continue;
      }
      const n = readyEndpoints.get(target) ?? 0;
      edges.push({ from: w.name, to: target, state: n ? "ok" : "bad", label: n ? `${n} ready endpoint${n === 1 ? "" : "s"}` : "no endpoints" });
    }
  }

  const names = workloads.map((w) => w.name);
  const events: EventView[] = raw.events
    .filter((e) => e.type === "Warning")
    .map((e) => {
      const obj = e.involvedObject ?? {};
      return {
        time: e.lastTimestamp || e.eventTime || e.metadata.creationTimestamp || null,
        kind: obj.kind ?? null,
        object: obj.name ?? null,
        reason: e.reason ?? null,
        message: (e.message || "").trim(),
        count: e.count || e.series?.count || 1,
        workload: ownerOf(obj.name ?? "", names),
      };
    })
    .sort((a, b) => byString(b.time ?? "", a.time ?? "")); // newest first; stable for ties
  return { workloads, edges, events: events.slice(0, 40) };
}
