// Runs kubectl without a shell, with the investigator's credentials only.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type ExecResult = {
  argv: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
  outputCapped: boolean;
  spawnError?: string;
};

export interface Kubectl {
  run(args: string[]): Promise<ExecResult>;
}

export type KubectlOptions = {
  kubectl: string; // absolute path to the binary
  kubeconfig: string; // the investigator's kubeconfig, never the admin one
  timeoutMs?: number;
  maxBytes?: number; // stop reading and kill the process past this much output
};

/**
 * The child gets an explicit, minimal environment: the investigator kubeconfig,
 * a scratch HOME and nothing else, so no API key or admin KUBECONFIG leaks in.
 * Its working directory is an empty folder, because `-f`, `-k` and
 * `kubectl kustomize` read relative paths and the scenario folders hold the answers.
 */
export function realKubectl(opts: KubectlOptions): Kubectl {
  const cwd = mkdtempSync(join(tmpdir(), "harness-cwd-"));
  const home = mkdtempSync(join(tmpdir(), "harness-home-"));
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const maxBytes = opts.maxBytes ?? 2_000_000;
  const env = { KUBECONFIG: opts.kubeconfig, HOME: home, PATH: "/usr/bin:/bin" };

  return {
    run(args) {
      const argv = [opts.kubectl, ...args];
      const started = performance.now();
      return new Promise((resolve) => {
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        let bytes = 0;
        let timedOut = false;
        let outputCapped = false;
        let spawnError: string | undefined;

        // Its own process group, so a timeout kills anything it started too.
        const child = spawn(opts.kubectl, args, { cwd, env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        const killAll = () => {
          try {
            if (child.pid) process.kill(-child.pid, "SIGKILL");
          } catch {
            // already gone
          }
        };
        const timer = setTimeout(() => {
          timedOut = true;
          killAll();
        }, timeoutMs);
        const collect = (into: Buffer[]) => (chunk: Buffer) => {
          if (outputCapped) return;
          bytes += chunk.length;
          into.push(chunk);
          if (bytes > maxBytes) {
            outputCapped = true;
            killAll();
          }
        };
        child.stdout.on("data", collect(out));
        child.stderr.on("data", collect(err));
        child.on("error", (e) => {
          spawnError = e.message;
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({
            argv,
            exitCode: code,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8"),
            ms: Math.round(performance.now() - started),
            timedOut,
            outputCapped,
            ...(spawnError ? { spawnError } : {}),
          });
        });
      });
    },
  };
}

/**
 * Split a command string into argv the way a shell would for plain words and
 * quotes, without any shell features: `|`, `;`, `$(...)` and `>` stay literal
 * arguments. A leading "kubectl" is dropped.
 */
export function splitArgs(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else current += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < command.length && '"\\$`'.includes(command[i + 1]!)) current += command[++i];
      else current += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\" && i + 1 < command.length) {
      current += command[++i];
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) args.push(current);
      current = "";
      inWord = false;
    } else {
      current += c;
      inWord = true;
    }
  }
  if (quote) throw new Error(`unterminated ${quote} quote`);
  if (inWord) args.push(current);
  if (args[0] === "kubectl") args.shift();
  return args;
}
