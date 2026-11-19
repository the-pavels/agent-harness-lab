// The full harness's allow-list: what each tool may touch, and the exact kubectl
// arguments it runs.
//
// The model never writes a command. It fills in fields, and these functions
// turn the fields into argv: every value it supplied goes in as one
// `--flag=value` argument, or as an object name that matches NAME (so it can't
// start with "-" or contain "/"). Nothing here can produce a verb other than
// get, describe or logs, a kind outside KINDS, or a namespace outside the
// policy. The read-only ServiceAccount is still the wall to rely on; this is
// the wall that gives the model a useful error.

export const KINDS = [
  "pods",
  "deployments",
  "replicasets",
  "statefulsets",
  "daemonsets",
  "jobs",
  "services",
  "endpointslices",
  "persistentvolumeclaims",
  "configmaps",
] as const;
export type Kind = (typeof KINDS)[number];

/** Kinds that can be listed but not described, and why. */
export const LIST_ONLY: Partial<Record<Kind, string>> = {
  configmaps: "describe prints a ConfigMap's data, so ConfigMaps can only be listed",
};

/** A Kubernetes object name: lowercase letters, digits, "-" and ".", starting and ending with a letter or digit. */
export const NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
/** A label selector: keys, values, =, ==, !=, commas, and in/notin sets. */
export const SELECTOR = /^[A-Za-z0-9_./=!,() -]{1,256}$/;

export const DEFAULT_TAIL = 100;
export const MAX_TAIL = 500;
/** With grep, this many of the newest lines are searched. */
export const GREP_WINDOW = 2000;

export type Policy = { namespaces: readonly string[] };

export type Built = { argv: string[] } | { denied: string } | { invalid: string };

const isKind = (k: string): k is Kind => (KINDS as readonly string[]).includes(k);

function checkNamespace(namespace: string, p: Policy): Built | null {
  if (p.namespaces.includes(namespace)) return null;
  return { denied: `namespace "${namespace}" is not allowed. Allowed: ${p.namespaces.join(", ")}.` };
}

function checkKind(kind: string): Built | null {
  if (isKind(kind)) return null;
  return { denied: `kind "${kind}" is not allowed. Allowed: ${KINDS.join(", ")}.` };
}

function checkName(field: string, name: string): Built | null {
  if (NAME.test(name)) return null;
  return { invalid: `${field} "${name}" is not a valid object name (lowercase letters, digits, "-" and ".")` };
}

export function buildList(a: { kind: string; namespace: string; label_selector?: string | undefined }, p: Policy): Built {
  const refused = checkKind(a.kind) ?? checkNamespace(a.namespace, p);
  if (refused) return refused;
  if (a.label_selector !== undefined && !SELECTOR.test(a.label_selector)) {
    return { invalid: `label_selector "${a.label_selector}" has characters a label selector can't have` };
  }
  return { argv: ["get", a.kind, `--namespace=${a.namespace}`, "--show-labels", ...(a.label_selector ? [`--selector=${a.label_selector}`] : [])] };
}

export function buildDescribe(a: { kind: string; namespace: string; name: string }, p: Policy): Built {
  const refused = checkKind(a.kind) ?? checkNamespace(a.namespace, p) ?? checkName("name", a.name);
  if (refused) return refused;
  const listOnly = LIST_ONLY[a.kind as Kind];
  if (listOnly) return { denied: `${listOnly}. Use list_resources.` };
  return { argv: ["describe", a.kind, a.name, `--namespace=${a.namespace}`] };
}

export type LogsArgs = { namespace: string; pod: string; container?: string | undefined; previous?: boolean | undefined; tail_lines?: number | undefined; grep?: string | undefined };

export function buildLogs(a: LogsArgs, p: Policy): Built {
  const refused = checkNamespace(a.namespace, p) ?? checkName("pod", a.pod) ?? (a.container === undefined ? null : checkName("container", a.container));
  if (refused) return refused;
  const tail = a.tail_lines ?? DEFAULT_TAIL;
  if (!Number.isInteger(tail) || tail < 1 || tail > MAX_TAIL) return { invalid: `tail_lines must be a whole number from 1 to ${MAX_TAIL}` };
  return {
    argv: [
      "logs",
      a.pod,
      `--namespace=${a.namespace}`,
      `--tail=${a.grep ? GREP_WINDOW : tail}`,
      ...(a.container ? [`--container=${a.container}`] : []),
      ...(a.previous ? ["--previous"] : []),
    ],
  };
}

export function buildEvents(a: { namespace: string; object_name?: string | undefined }, p: Policy): Built {
  const refused = checkNamespace(a.namespace, p) ?? (a.object_name === undefined ? null : checkName("object_name", a.object_name));
  if (refused) return refused;
  return { argv: ["get", "events", `--namespace=${a.namespace}`, "--output=json", ...(a.object_name ? [`--field-selector=involvedObject.name=${a.object_name}`] : [])] };
}
