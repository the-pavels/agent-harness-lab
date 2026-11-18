// JSONL logs: one transcript per run with everything, and a separate audit
// log with only the commands that actually ran.
import { appendFileSync } from "node:fs";

export interface EventLog {
  write(event: Record<string, unknown>): void;
}

export function jsonlFile(path: string): EventLog {
  return {
    write(event) {
      appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
    },
  };
}

export function memoryLog(): EventLog & { events: Record<string, unknown>[] } {
  const events: Record<string, unknown>[] = [];
  return {
    events,
    write(event) {
      events.push(event);
    },
  };
}
