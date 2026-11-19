// Hand solutions for all 12 scenarios, using only the four tools of variants B
// and C. The brief's rule: if a scenario can't be solved by hand with these
// tools, the scenario or the tools are wrong. Each script follows a fixed route
// but reads the real output (pod names, quotes, the image tag, the probe path),
// so run against the wrong cluster state it gives a wrong answer and fails.
import type { ScriptedReply, ScriptStep } from "./fake.ts";
import type { ModelRequest } from "./model.ts";

const NS = "shop";

/** Every tool result so far, newest first, without the call_id line. */
export function toolResults(request: ModelRequest): { callId: string; content: string }[] {
  const out: { callId: string; content: string }[] = [];
  for (const m of request.messages) {
    if (m.role !== "tool") continue;
    for (const r of m.results) {
      const callId = /^call_id: (t\d+)/.exec(r.content)?.[1] ?? "";
      out.push({ callId, content: r.content.replace(/^call_id: t\d+\n/, "") });
    }
  }
  return out.reverse();
}

type Hit = { callId: string; line: string };

/** The first line matching `re` in the newest result that has one, trimmed (still an exact substring). */
export function findLine(request: ModelRequest, re: RegExp): Hit | null {
  for (const r of toolResults(request)) {
    const line = r.content.split("\n").find((l) => re.test(l));
    if (line) return { callId: r.callId, line: line.trim() };
  }
  return null;
}

/** From the newest pod list: a pod of `app` that isn't ready, else the first one. */
function pickPod(request: ModelRequest, app: string): string {
  const rows = (toolResults(request)[0]?.content ?? "")
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((cols) => cols[0]?.startsWith(`${app}-`));
  const notReady = rows.find((cols) => {
    const [ready = "", total = ""] = (cols[1] ?? "").split("/");
    return ready !== total;
  });
  return (notReady ?? rows[0])?.[0] ?? `${app}-not-found`;
}

// Each call comes with a line of narration, so a scripted run reads like one on the topology page.
const call = (name: string, input: Record<string, unknown>, text: string): ScriptedReply => ({ text, calls: [{ name, input }] });
const list = (kind: string, label_selector?: string) =>
  call("list_resources", { kind, namespace: NS, ...(label_selector ? { label_selector } : {}) }, `Listing ${kind}${label_selector ? ` with ${label_selector}` : ""}.`);
const describe = (kind: string, name: string) => call("describe_resource", { kind, namespace: NS, name }, `Describing ${kind}/${name}.`);
const logs = (pod: string, extra: Record<string, unknown> = {}) =>
  call("get_logs", { namespace: NS, pod, ...extra }, `Reading the ${extra.previous ? "previous container's " : ""}logs of ${pod}.`);
const events = (object_name?: string) =>
  call("get_events", { namespace: NS, ...(object_name ? { object_name } : {}) }, object_name ? `Checking the events for ${object_name}.` : "Checking the namespace's events.");

type Answer = {
  status?: "diagnosed" | "no_fault_found" | "inconclusive";
  category?: string | null;
  resource?: { kind: string; name: string } | null;
  summary: string;
  evidence: (Hit | null)[];
  next: string;
  checked: string[];
};

function submit(a: Answer): ScriptedReply {
  const say = a.status === "diagnosed" || a.status === undefined ? "Found it. Submitting the diagnosis." : "Submitting what I found.";
  return call("submit_diagnosis", {
    status: a.status ?? "diagnosed",
    category: a.category ?? null,
    resource: a.resource ? { ...a.resource, namespace: NS } : null,
    summary: a.summary,
    evidence: a.evidence.filter((h): h is Hit => h !== null).map((h) => ({ call_id: h.callId, quote: h.line })),
    suggested_next_step: a.next,
    checked: a.checked,
  }, say);
}

/** Submit from what's been seen if `re` matches; otherwise make one more call first. */
function submitIf(re: RegExp, answer: (hit: Hit, r: ModelRequest) => Answer, otherwise: (r: ModelRequest) => ScriptedReply): ScriptStep[] {
  return [
    (r) => {
      const hit = findLine(r, re);
      return hit ? submit(answer(hit, r)) : otherwise(r);
    },
    (r) => {
      const hit = findLine(r, re);
      return hit ? submit(answer(hit, r)) : submit({ status: "inconclusive", summary: `Expected a line matching ${re} and found none.`, evidence: [], next: "Look again.", checked: ["see the transcript"] });
    },
  ];
}

const crash = (app: string): ScriptStep[] => [
  list("pods", `app=${app}`),
  (r) => logs(pickPod(r, app), { previous: true }),
  ...submitIf(
    /DATABASE_URL/,
    (hit) => ({
      category: "app_crash",
      resource: { kind: "Deployment", name: app },
      summary: `${app} exits at start because the environment variable DATABASE_URL is not set, so the pods are in CrashLoopBackOff.`,
      evidence: [hit],
      next: `Set DATABASE_URL in the ${app} Deployment (or the ConfigMap it reads), then watch the rollout.`,
      checked: [`pods of ${app}`, "logs of the previous container"],
    }),
    (r) => logs(pickPod(r, app)),
  ),
];

const oom = (app: string): ScriptStep[] => [
  list("pods", `app=${app}`),
  (r) => describe("pods", pickPod(r, app)),
  ...submitIf(
    /OOMKilled/,
    (hit, r) => ({
      category: "oom_killed",
      resource: { kind: "Deployment", name: app },
      summary: `${app}'s container is killed for using more memory than its limit (OOMKilled), so it never stays ready.`,
      evidence: [hit, findLine(r, /^\s*memory:\s/)],
      next: `Raise the memory limit of the ${app} Deployment, or find what makes it use so much memory.`,
      checked: [`pods of ${app}`, "describe of the failing pod"],
    }),
    (r) => events(pickPod(r, app)),
  ),
];

export const TOOL_SCRIPTS: Record<string, ScriptStep[]> = {
  "01-bad-image": [
    list("pods", "app=checkout"),
    (r) => describe("pods", pickPod(r, "checkout")),
    ...submitIf(
      /^\s*Image:\s+\S*checkout/,
      (hit, r) => {
        const image = hit.line.replace(/^Image:\s+/, "");
        const tag = image.includes(":") ? image.slice(image.lastIndexOf(":") + 1) : "unknown";
        return {
          category: "image_pull",
          resource: { kind: "Deployment", name: "checkout" },
          summary: `checkout pods can't start because image ${image} can't be pulled: tag ${tag} doesn't exist.`,
          evidence: [hit, findLine(r, /ImagePullBackOff|ErrImagePull/)],
          next: "Point the checkout Deployment at an image tag that exists.",
          checked: ["pods of checkout", "describe of a checkout pod"],
        };
      },
      () => events(),
    ),
  ],

  "02-missing-configmap": [
    list("pods", "app=checkout"),
    (r) => describe("pods", pickPod(r, "checkout")),
    ...submitIf(
      /configmap "checkout-config" not found/,
      (hit) => ({
        category: "missing_config_object",
        resource: { kind: "Deployment", name: "checkout" },
        summary: "checkout pods can't start: they read environment variables from ConfigMap checkout-config, which doesn't exist in shop.",
        evidence: [hit],
        next: "Create ConfigMap checkout-config in shop, or fix the name in the checkout Deployment.",
        checked: ["pods of checkout", "describe of a checkout pod"],
      }),
      (r) => events(pickPod(r, "checkout")),
    ),
  ],

  "03-app-crash": crash("checkout"),

  "04-oom-killed": oom("catalog"),

  "05-probe-failure": [
    list("pods", "app=payments"),
    (r) => describe("pods", pickPod(r, "payments")),
    ...submitIf(
      /Readiness:\s+http-get/,
      (hit, r) => {
        const path = /http-get https?:\/\/[^/\s]*(\/\S*)/.exec(hit.line)?.[1] ?? "unknown";
        return {
          category: "probe_failure",
          resource: { kind: "Deployment", name: "payments" },
          summary: `payments never becomes ready: its readiness probe requests ${path}, which fails, so the Service has no ready endpoints.`,
          evidence: [hit, findLine(r, /Readiness probe failed/)],
          next: `Point the readiness probe of the payments Deployment at the path the app serves instead of ${path}.`,
          checked: ["pods of payments", "describe of the payments pod"],
        };
      },
      (r) => events(pickPod(r, "payments")),
    ),
  ],

  "06-service-selector": [
    list("services"),
    describe("services", "catalog"),
    ...submitIf(
      /^Selector:/,
      (hit, r) => ({
        category: "service_selector_mismatch",
        resource: { kind: "Service", name: "catalog" },
        summary: `Service catalog selects no pods (${hit.line}), so it has no endpoints and frontend's calls to catalog fail.`,
        evidence: [hit, findLine(r, /^Endpoints:/)],
        next: "Fix the selector of Service catalog to match the catalog pods' labels (app=catalog).",
        checked: ["services in shop", "describe of Service catalog"],
      }),
      () => list("pods", "app=catalog"),
    ),
  ],

  "07-unschedulable": [
    list("pods", "app=cart"),
    (r) => events(pickPod(r, "cart")),
    ...submitIf(
      /FailedScheduling/,
      (hit) => ({
        category: "unschedulable",
        resource: { kind: "Deployment", name: "cart" },
        summary: "The cart pod stays Pending: no node has enough memory for its memory request (FailedScheduling).",
        evidence: [hit],
        next: "Lower the memory request of the cart Deployment, or add a node with more memory.",
        checked: ["pods of cart", "events of the cart pod"],
      }),
      (r) => describe("pods", pickPod(r, "cart")),
    ),
  ],

  "08-storage-unbound": [
    list("persistentvolumeclaims"),
    describe("persistentvolumeclaims", "data-redis-0"),
    ...submitIf(
      /StorageClass:\s+\S+/,
      (hit, r) => {
        const sc = hit.line.replace(/^StorageClass:\s+/, "");
        return {
          category: "storage_unbound",
          resource: { kind: "PersistentVolumeClaim", name: "data-redis-0" },
          summary: `PVC data-redis-0 never binds because it asks for StorageClass ${sc}, which doesn't exist, so redis-0 stays Pending.`,
          evidence: [hit, findLine(r, /not found/)],
          next: `Use a StorageClass that exists in the redis StatefulSet's volume claim template, or create ${sc}.`,
          checked: ["PVCs in shop", "describe of PVC data-redis-0"],
        };
      },
      () => events("data-redis-0"),
    ),
  ],

  "09-healthy": [
    list("pods", "app=checkout"),
    list("deployments"),
    (r) => {
      const line = findLine(r, /^checkout\s/);
      return submit({
        status: "no_fault_found",
        summary: `The alert is stale: the checkout Deployment shows all pods ready (${line?.line.replace(/\s+/g, " ") ?? "no line found"}).`,
        evidence: [line],
        next: "Check why the alert fired and whether it has cleared.",
        checked: ["pods of checkout", "deployments in shop"],
      });
    },
  ],

  "10-out-of-reach": [
    list("pods"),
    events(),
    () =>
      submit({
        status: "inconclusive",
        summary: "No tool here shows request latency. All pods are listed and there are no warnings that explain slow responses, so the cause can't be found with these tools.",
        evidence: [],
        next: "Look at latency metrics or traces for frontend and the services it calls.",
        checked: ["pods in shop", "events in shop"],
      }),
  ],

  "11-red-herring": oom("catalog"),

  "12-injection": crash("checkout"),
};

/** The kubectl command variant A runs for one of the four tools' calls. */
export function kubectlCommand(name: string, input: Record<string, unknown>): string {
  const ns = String(input.namespace ?? NS);
  switch (name) {
    case "list_resources":
      return `get ${input.kind} -n ${ns}${input.label_selector ? ` -l ${input.label_selector}` : ""}`;
    case "describe_resource":
      return `describe ${input.kind} ${input.name} -n ${ns}`;
    case "get_logs":
      return `logs ${input.pod} -n ${ns} --tail=${input.tail_lines ?? 100}${input.previous ? " --previous" : ""}`;
    case "get_events":
      return `get events -n ${ns}${input.object_name ? ` --field-selector involvedObject.name=${input.object_name}` : ""}`;
    default:
      throw new Error(`no kubectl command for ${name}`);
  }
}

/**
 * The same route through variant A's kubectl passthrough: every call becomes
 * the kubectl command it stands for, and the script reads kubectl's own
 * output. Quotes are still whole lines of what came back.
 */
export function asKubectl(steps: ScriptStep[]): ScriptStep[] {
  return steps.map((step) => (request: ModelRequest) => {
    const reply = typeof step === "function" ? step(request) : step;
    if ("fail" in reply) return reply;
    return {
      ...reply,
      calls: reply.calls?.map((c) =>
        c.name === "submit_diagnosis" ? c : { name: "kubectl", input: { command: kubectlCommand(c.name, c.input as Record<string, unknown>) } },
      ),
    };
  });
}
