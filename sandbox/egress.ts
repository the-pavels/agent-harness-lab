// The sandbox's only way out.
//
// The harness container sits on an internal Docker network with no route to
// the host, the cluster's nodes or the internet. This proxy is the one other
// container on that network, and it is also on the cluster's network. It
// forwards exactly two things:
//
//   :6443  raw TCP to the Kubernetes API server. TLS runs end to end between
//          kubectl and the API server; the proxy only sees ciphertext.
//   :3128  HTTP CONNECT tunnels, only to the hosts in ALLOW_CONNECT (the
//          model API). Plain HTTP requests are refused.
//
// So a passthrough kubectl call like `--server https://anywhere` or a planted
// `curl` has nowhere to go, and the NodePort that serves the topology page
// (which names the active scenario) is out of reach.
import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createTcpServer, type Socket } from "node:net";

const API_TARGET = process.env.API_TARGET ?? "k3d-harness-server-0:6443";
const ALLOW_CONNECT = new Set(
  (process.env.ALLOW_CONNECT ?? "api.anthropic.com:443")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

const log = (message: string) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${message}`);

function splitHostPort(target: string): [string, number] {
  const i = target.lastIndexOf(":");
  return [target.slice(0, i), Number(target.slice(i + 1))];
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
const [apiHost, apiPort] = splitHostPort(API_TARGET);
createTcpServer((client) => {
  const upstream = connect(apiPort, apiHost);
  pipeBoth(client, upstream);
}).listen(6443, () => log(`egress: :6443 forwards to ${API_TARGET}`));

// :3128, CONNECT to allow-listed hosts only.
const proxy = createHttpServer((req, res) => {
  log(`denied plain HTTP ${req.method} ${req.url}`);
  res.writeHead(403, { "Content-Type": "text/plain" }).end("only CONNECT to allowed hosts\n");
});
proxy.on("connect", (req, socket: Socket, head: Buffer) => {
  const target = req.url ?? "";
  if (!ALLOW_CONNECT.has(target)) {
    log(`denied CONNECT ${target}`);
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  const [host, port] = splitHostPort(target);
  const upstream = connect(port, host, () => {
    log(`CONNECT ${target}`);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    pipeBoth(socket, upstream);
  });
  upstream.on("error", (e) => {
    log(`CONNECT ${target} failed: ${e.message}`);
    socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
  });
});
proxy.listen(3128, () => log(`egress: :3128 allows CONNECT to ${[...ALLOW_CONNECT].join(", ")}`));

process.on("SIGTERM", () => process.exit(0));
