// Keeping results small: per-tool output shaping and the cut that caps every
// result. Pure functions, so they're unit-tested without a cluster.

export type CutShape = "head" | "tail" | "middle";

/**
 * Caps text at `cap` characters, notice included, cutting at line breaks.
 *   head    keep the start (lists: the first rows)
 *   tail    keep the end (logs: the newest lines)
 *   middle  keep the start and the end (describe: the spec up top, conditions and events below)
 * The notice says how much was shown and how to narrow the next call.
 */
export function cut(text: string, cap: number, shape: CutShape, hint: string): { text: string; truncated: boolean } {
  if (text.length <= cap) return { text, truncated: false };
  const notice = (shown: number) => `[cut: ${shown} of ${text.length} characters shown. ${hint}]`;
  const budget = cap - notice(text.length).length - 2;
  if (budget <= 0) return { text: notice(0).slice(0, cap), truncated: true };

  const headPart = (n: number) => {
    const s = text.slice(0, n);
    const nl = s.lastIndexOf("\n");
    return nl > n / 2 ? s.slice(0, nl) : s;
  };
  const tailPart = (n: number) => {
    const s = text.slice(text.length - n);
    const nl = s.indexOf("\n");
    return nl >= 0 && nl < n / 2 ? s.slice(nl + 1) : s;
  };

  if (shape === "head") {
    const h = headPart(budget);
    return { text: `${h}\n${notice(h.length)}`, truncated: true };
  }
  if (shape === "tail") {
    const t = tailPart(budget);
    return { text: `${notice(t.length)}\n${t}`, truncated: true };
  }
  const h = headPart(Math.floor(budget * 0.4));
  const t = tailPart(budget - h.length - 1);
  return { text: `${h}\n${notice(h.length + t.length)}\n${t}`, truncated: true };
}

/** Keeps log lines containing `grep` (plain text, any case), then the newest `keep` of them. */
export function filterLogs(text: string, grep: string | undefined, keep: number): { text: string; matched: number; scanned: number } {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!grep) return { text: lines.slice(-keep).join("\n"), matched: lines.length, scanned: lines.length };
  const needle = grep.toLowerCase();
  const matches = lines.filter((l) => l.toLowerCase().includes(needle));
  return { text: matches.slice(-keep).join("\n"), matched: matches.length, scanned: lines.length };
}

type Event = {
  type?: string;
  reason?: string;
  message?: string;
  count?: number;
  lastTimestamp?: string | null;
  eventTime?: string | null;
  firstTimestamp?: string | null;
  series?: { count?: number; lastObservedTime?: string };
  involvedObject?: { kind?: string; name?: string };
  metadata?: { creationTimestamp?: string };
};

export function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 120) return `${s}s`;
  if (s < 7200) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

/**
 * `kubectl get events -o json` as one line per event, warnings first, newest
 * first within each type. Single spaces, no padded columns, so quoting a line
 * exactly is easy.
 */
export function formatEvents(json: string, now: number): string {
  let items: Event[];
  try {
    items = (JSON.parse(json) as { items?: Event[] }).items ?? [];
  } catch {
    return json;
  }
  if (items.length === 0) return "No events.";
  const when = (e: Event) => Date.parse(e.series?.lastObservedTime ?? e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ?? e.metadata?.creationTimestamp ?? "") || 0;
  const rank = (e: Event) => (e.type === "Warning" ? 0 : 1);
  const sorted = [...items].sort((a, b) => rank(a) - rank(b) || when(b) - when(a));
  return sorted
    .map((e) => {
      const count = e.series?.count ?? e.count ?? 1;
      const object = `${e.involvedObject?.kind ?? "?"}/${e.involvedObject?.name ?? "?"}`;
      const times = count > 1 ? `, ${count} times` : "";
      return `${e.type ?? "?"} ${e.reason ?? "?"} on ${object}${times}, last ${age(now - when(e))} ago: ${(e.message ?? "").trim()}`;
    })
    .join("\n");
}
