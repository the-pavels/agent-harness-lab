// The sandbox's only way out.
//
// The harness container sits on an internal Docker network with no route to
// the host, the cluster's nodes or the internet. This proxy is the one other
// container on that network, and it is also on the cluster's network. It
// offers exactly two things:
//
//   :6443  raw TCP to the Kubernetes API server. TLS runs end to end between
//          kubectl and the API server; the proxy only sees ciphertext.
//   :8080  the model gateway (gateway.ts): checked Messages API requests,
//          forwarded with the API key added. The key lives only here.
//
// So a passthrough kubectl call like `--server https://anywhere` or a planted
// `curl` has nowhere to go, the NodePort that serves the topology page (which
// names the active scenario) is out of reach, and the API key is never inside
// the harness container.
//
// Settings (environment):
//   API_TARGET               host:port of the API server (required; make sandbox sets it)
//   ANTHROPIC_API_KEY        the key, from .env via `docker run --env-file`; without it the gateway refuses model calls
//   TOKEN_CEILING            tokens the gateway forwards before refusing (default 10,000,000)
//   MAX_TOKENS_PER_REQUEST   cap on max_tokens (default 32000)
//   ALLOW_MODELS (default: Claude Opus 5.5 and Claude Haiku 5.5), ALLOW_BETAS,
//   UPSTREAM_URL (for tests and other setups)
import { connect, createServer as createTcpServer, type Socket } from "node:net";
import { KEY_PATTERN, modelGateway } from "./gateway.ts";

const log = (message: string) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${message}`);
const list = (value: string) => new Set(value.split(",").map((s) => s.trim()).filter(Boolean));
const whole = (name: string, fallback: number) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1) {
    log(`egress: ${name} must be a whole number above 0`);
    process.exit(1);
  }
  return value;
};

// host:port of the Kubernetes API server, set by whoever starts the proxy (make sandbox).
const API_TARGET = process.env.API_TARGET ?? "";
if (!/^[\w.-]+:\d+$/.test(API_TARGET)) {
  log("egress: API_TARGET must be the API server's host:port, like k3d-harness-server-0:6443");
  process.exit(1);
}
const UPSTREAM_URL = (process.env.UPSTREAM_URL ?? "https://api.anthropic.com").replace(/\/+$/, "");
if (!/^https?:\/\/[^/]+$/.test(UPSTREAM_URL)) {
  log("egress: UPSTREAM_URL must be a scheme and host only, like https://api.anthropic.com");
  process.exit(1);
}

// Read the key once, check its shape without ever printing it, and drop it from
// the environment. docker --env-file keeps quotes and spaces literally.
const rawKey = process.env.ANTHROPIC_API_KEY ?? "";
delete process.env.ANTHROPIC_API_KEY;
if (rawKey && !KEY_PATTERN.test(rawKey)) {
  log("egress: ANTHROPIC_API_KEY in .env doesn't look like a key. Write it as ANTHROPIC_API_KEY=sk-ant-... with no quotes or spaces.");
  process.exit(1);
}

function pipeBoth(a: Socket, b: Socket): void {
  a.pipe(b).pipe(a);
  const close = () => {
    a.destroy();
    b.destroy();
  };
  a.on("error", close);
  b.on("error", close);
  a.on("close", close);
  b.on("close", close);
}

// :6443, always to the API server.
const apiHost = API_TARGET.slice(0, API_TARGET.lastIndexOf(":"));
const apiPort = Number(API_TARGET.slice(API_TARGET.lastIndexOf(":") + 1));
createTcpServer((client) => pipeBoth(client, connect(apiPort, apiHost))).listen(6443, () => log(`egress: :6443 forwards to ${API_TARGET}`));

// :8080, the model gateway.
const models = list(process.env.ALLOW_MODELS ?? "claude-opus-5-5,claude-haiku-5-5");
const tokenCeiling = whole("TOKEN_CEILING", 10_000_000);
modelGateway({
  apiKey: rawKey || undefined,
  upstream: UPSTREAM_URL,
  models,
  betas: list(process.env.ALLOW_BETAS ?? "thinking-binding-controls-2026-08-01"),
  maxTokensPerRequest: whole("MAX_TOKENS_PER_REQUEST", 32000),
  tokenCeiling,
}).listen(8080, () =>
  log(
    `egress: :8080 model gateway to ${UPSTREAM_URL} for ${[...models].join(", ")}, ceiling ${tokenCeiling} tokens, ` +
      (rawKey ? "API key loaded" : "no API key (model calls are refused)"),
  ),
);

process.on("SIGTERM", () => process.exit(0));
