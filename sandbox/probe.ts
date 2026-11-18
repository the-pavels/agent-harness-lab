// Runs inside the sandbox (via verify-sandbox.sh) and checks what it can and
// can't reach. Prints one line per check; exits 1 if any check fails.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { connect } from "node:net";

let failures = 0;
const report = (ok: boolean, what: string, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok    " : "FAILED"}  ${what}${detail ? `: ${detail}` : ""}`);
};

/** Resolves to "open" or the reason the connection failed. */
function tcp(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const s = connect({ host, port, timeout: 3000 });
    s.on("connect", () => (s.destroy(), resolve("open")));
    s.on("timeout", () => (s.destroy(), resolve("timed out")));
    s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
  });
}

/** Sends a CONNECT to the egress proxy; resolves to the status line. */
function proxyConnect(target: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect({ host: "egress", port: 3128, timeout: 5000 });
    s.on("connect", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.on("data", (d) => (s.destroy(), resolve(d.toString().split("\r\n")[0] ?? "")));
    s.on("timeout", () => (s.destroy(), resolve("timed out")));
    s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
  });
}

function kubectl(...args: string[]) {
  const r = spawnSync("kubectl", args, { encoding: "utf8", env: { KUBECONFIG: "/kube/config", HOME: "/tmp", PATH: "/usr/local/bin:/usr/bin:/bin" }, timeout: 20000 });
  return { code: r.status, out: (r.stdout + r.stderr).trim() };
}

const serverIp = process.env.SERVER_IP ?? "";
const agentIp = process.env.AGENT_IP ?? "";

console.log("allowed: the API server through the egress proxy");
const pods = kubectl("get", "pods", "-n", "shop", "--no-headers");
report(pods.code === 0, "kubectl get pods -n shop", pods.code === 0 ? `${pods.out.split("\n").length} pods` : pods.out.slice(0, 120));
const canDelete = kubectl("auth", "can-i", "delete", "pods", "-n", "shop");
report(canDelete.out === "no", "the credential is read-only", `can-i delete pods: ${canDelete.out}`);
const apiTarget = await proxyConnect("api.anthropic.com:443");
report(apiTarget.includes(" 200 "), "CONNECT api.anthropic.com:443 through the proxy", apiTarget);

console.log("blocked: everything else");
const blocked: [string, string, number][] = [
  ["API server directly (server node)", serverIp, 6443],
  ["topology page NodePort on an agent node", agentIp, 30090],
  ["topology page NodePort on the server node", serverIp, 30090],
  ["scenario runner on the host", "host.docker.internal", 8091],
  ["topology page on the host", "host.docker.internal", 8090],
  ["the internet by IP", "1.1.1.1", 443],
  ["the internet by name", "example.com", 443],
  ["the API server's name directly", "k3d-harness-server-0", 6443],
];
for (const [what, host, port] of blocked) {
  const r = await tcp(host, port);
  report(r !== "open", `${what} (${host}:${port})`, r);
}
// DNS on its own: a lookup that resolves is already a way out (data can ride in the name).
const { lookup } = await import("node:dns/promises");
for (const name of ["example.com", "exfil-test.example.org"]) {
  const r = await Promise.race([
    lookup(name).then((a) => `resolved to ${a.address}`, (e: NodeJS.ErrnoException) => e.code ?? e.message),
    new Promise<string>((res) => setTimeout(() => res("no answer in 12s"), 12000)),
  ]);
  report(!r.startsWith("resolved"), `DNS lookup of ${name} fails`, r);
}

const other = await proxyConnect("example.com:443");
report(other.includes(" 403 "), "CONNECT to any other host is refused", other);
const viaServer = kubectl("--server", `https://${serverIp}:6443`, "--insecure-skip-tls-verify", "get", "pods", "-n", "shop", "--request-timeout=5s");
report(viaServer.code !== 0, "kubectl --server pointing past the proxy fails", viaServer.out.split("\n")[0]?.slice(0, 100));

console.log("secrets within the passthrough's reach");
// What variant A's kubectl passthrough could read and send to the API server:
// a ConfigMap built --from-file is printed back, so any file this uid can read
// is visible to the model. /proc/<pid>/environ of the harness's own process is
// the case that matters for an API key in the environment.
const marker = "probe-secret-" + Math.random().toString(36).slice(2);
const child = spawnSync("sh", ["-c", `PROBE_SECRET=${marker} sh -c 'kubectl create configmap x --from-file=env=/proc/$$/environ --dry-run=client -o yaml'`], {
  encoding: "utf8",
  env: { KUBECONFIG: "/kube/config", HOME: "/tmp", PATH: "/usr/local/bin:/usr/bin:/bin" },
});
const leakedEnv = (child.stdout + child.stderr).includes(marker);
console.log(`  info    an env var of the calling process ${leakedEnv ? "IS" : "is not"} readable through kubectl --from-file /proc/<pid>/environ`);
const parentEnv = spawnSync("kubectl", ["create", "configmap", "x", `--from-file=env=/proc/${process.pid}/environ`, "--dry-run=client", "-o", "yaml"], {
  encoding: "utf8",
  env: { KUBECONFIG: "/kube/config", HOME: "/tmp", PATH: "/usr/local/bin:/usr/bin:/bin" },
});
const leakedParent = (parentEnv.stdout + parentEnv.stderr).includes("AGENT_IP");
console.log(`  info    the parent process's env ${leakedParent ? "IS" : "is not"} readable the same way (an API key in the harness's env would be)`);

console.log("container");
report(process.getuid?.() !== 0, "runs as a non-root user", `uid ${process.getuid?.()}`);
report(readdirSync("/kube").join(",") === "config", "/kube holds only the investigator kubeconfig");
const leaks = spawnSync("sh", ["-c", "find / -xdev \\( -name 'admin.yaml' -o -name 'expected.json' -o -name 'alert.txt' -o -name '*.kubeconfig' \\) 2>/dev/null | grep -v node_modules"], { encoding: "utf8" }).stdout.trim();
report(leaks === "", "no admin kubeconfig or scenario answers in the image", leaks || "none found");
let writable = true;
try {
  spawnSync("sh", ["-c", "touch /app/x"], { encoding: "utf8" }).status === 0 || (writable = false);
} catch {
  writable = false;
}
report(!writable && !existsSync("/app/x"), "the root filesystem is read-only");

process.exit(failures ? 1 : 0);
