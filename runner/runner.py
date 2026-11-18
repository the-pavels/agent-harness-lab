"""Scenario runner for the topology page's buttons.

A loopback-only helper on your machine. The page (served from the cluster at
127.0.0.1:8090) calls it to run exactly two things, the same commands you
would type:

    make break SCENARIO=<id>     set up one fault scenario
    make reset-shop app          restore the healthy shop

It uses the project's admin kubeconfig through make, so it is locked down:
it listens on 127.0.0.1 only, checks the Host header, and answers only
requests whose Origin is the topology page. kubectl and curl send no Origin,
so nothing in the cluster can drive it. Scenario ids must match a folder
name; nothing from a request reaches a shell. Answer keys (expected.json)
are never served.

Run with `make runner` and leave it in a terminal.
"""
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = int(os.environ.get("RUNNER_PORT", "8091"))
VIZ_PORT = os.environ.get("VIZ_PORT", "8090")
ALLOWED_ORIGINS = {f"http://127.0.0.1:{VIZ_PORT}", f"http://localhost:{VIZ_PORT}"}
ALLOWED_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
JOB_TIMEOUT = int(os.environ.get("RUNNER_JOB_TIMEOUT", "600"))

ANSI = re.compile(r"\x1b\[[0-9;]*m")
# Log line fragment -> phase shown on the page. First match wins.
PHASES = [
    ("docker build", "Building images"),
    ("k3d image import", "Importing images"),
    ("delete namespace shop", "Resetting the namespace"),
    ("apply -k scenarios/", "Applying the scenario"),
    ("apply -k app/k8s", "Deploying the shop"),
    ("bringing up the rest of the shop", "Bringing up the shop"),
    ("rollout status", "Bringing up the shop"),
    ("starting traffic", "Starting traffic"),
    ("app/traffic/loadgen.yaml", "Starting traffic"),
    ("waiting for:", "Waiting for the fault"),
    ("letting traffic run", "Letting traffic run"),
]

_lock = threading.Lock()
_job = None          # the current or most recent job
_child = None        # its process, while running
_next_id = 1


def scenarios():
    """id, title and alert of every scenario folder. Never the answer key."""
    out = []
    base = os.path.join(ROOT, "scenarios")
    for name in sorted(os.listdir(base)):
        folder = os.path.join(base, name)
        if not os.path.isfile(os.path.join(folder, "kustomization.yaml")):
            continue
        try:
            with open(os.path.join(folder, "expected.json")) as f:
                title = json.load(f).get("title") or name
            with open(os.path.join(folder, "alert.txt")) as f:
                alert = f.read().strip()
        except (OSError, ValueError):
            title, alert = name, ""
        out.append({"id": name, "title": title, "alert": alert})
    return out


def _now():
    return round(time.time(), 1)


def _set_phase(job, name):
    if job["phase"] == name:
        return
    t = _now()
    if job["phases"]:
        last = job["phases"][-1]
        last["seconds"] = round(t - last["started"], 1)
    job["phases"].append({"name": name, "started": t, "seconds": None})
    job["phase"] = name


def _finish(job, state, error=None):
    t = _now()
    if job["phases"] and job["phases"][-1]["seconds"] is None:
        job["phases"][-1]["seconds"] = round(t - job["phases"][-1]["started"], 1)
    job.update(state=state, finished=t, error=error)
    print(f"runner: job {job['id']} {job['action']} {job.get('scenario') or ''} -> {state}"
          f" in {t - job['started']:.0f}s" + (f" ({error})" if error else ""), flush=True)


def _run(job, argv):
    global _child
    proc = subprocess.Popen(
        argv, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, bufsize=1, start_new_session=True,  # own process group, so we can kill all of it
    )
    with _lock:
        _child = proc
    timer = threading.Timer(JOB_TIMEOUT, lambda: _kill(proc))
    timer.start()
    for raw in proc.stdout:
        line = ANSI.sub("", raw).rstrip().replace(ROOT + "/", "").replace(ROOT, ".")
        if not line:
            continue
        with _lock:
            job["log"].append(line)
            job["last_line"] = line
            lowered = line.lower()
            for fragment, phase in PHASES:
                if fragment in lowered:
                    _set_phase(job, phase)
                    break
    code = proc.wait()
    timer.cancel()
    with _lock:
        _child = None
        job["exit_code"] = code
        if job.get("killed"):
            _finish(job, "failed", job["killed"])
        elif code == 0:
            _finish(job, "ready")
        elif code < 0:
            _finish(job, "failed", f"The setup was stopped before it finished (signal {-code}).")
        else:
            # The most specific line: our own timeouts, kubectl errors. Skip
            # make's "*** [target] Error 1" echoes, which say nothing.
            useful = [l for l in job["log"] if not l.startswith("make")]
            failure = next((l for l in reversed(useful) if "timed out" in l or "did not finish" in l), None) \
                or next((l for l in reversed(useful) if "error" in l.lower()), None)
            _finish(job, "failed", failure or f"The setup exited with code {code}.")


def _kill(proc, reason=None):
    with _lock:
        if _job and _child is proc:
            _job["killed"] = reason or f"timed out after {JOB_TIMEOUT}s"
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass


def start(action, scenario=None):
    """Start a job, or return an error string."""
    global _job, _next_id
    with _lock:
        if _job and _job["state"] == "running":
            return "busy"
        if action == "break":
            known = {s["id"]: s for s in scenarios()}
            if scenario not in known:
                return "unknown scenario"
            argv = ["make", "--no-print-directory", "break", f"SCENARIO={scenario}"]
            title = known[scenario]["title"]
        else:
            argv = ["make", "--no-print-directory", "reset-shop", "app"]
            scenario, title = None, "Healthy shop"
        _job = {
            "id": _next_id, "action": action, "scenario": scenario, "title": title,
            "state": "running", "started": _now(), "finished": None, "exit_code": None,
            "phase": None, "phases": [], "last_line": "", "error": None, "log": deque(maxlen=300),
        }
        _next_id += 1
        job = _job
    print(f"runner: job {job['id']} {action} {scenario or ''}", flush=True)
    threading.Thread(target=_run, args=(job, argv), daemon=True).start()
    return None


def job_view():
    with _lock:
        if not _job:
            return None
        view = {k: v for k, v in _job.items() if k not in ("log", "killed")}
        view["log_tail"] = list(_job["log"])[-25:]
        return view


class Handler(BaseHTTPRequestHandler):
    def _guard(self):
        """Return the allowed Origin, or None after sending a 403."""
        origin = self.headers.get("Origin")
        if self.headers.get("Host") not in ALLOWED_HOSTS or origin not in ALLOWED_ORIGINS:
            self._send(403, {"error": "forbidden"})
            return None
        return origin

    def _send(self, status, payload, origin=None, extra=None):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Vary", "Origin")
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        origin = self._guard()
        if origin:
            self._send(204, {}, origin, {
                "Access-Control-Allow-Methods": "GET, POST",
                "Access-Control-Allow-Headers": "Content-Type",
                "Access-Control-Max-Age": "600",
            })

    def do_GET(self):
        origin = self._guard()
        if not origin:
            return
        if self.path == "/api/scenarios":
            self._send(200, {"scenarios": scenarios()}, origin)
        elif self.path == "/api/job":
            self._send(200, {"job": job_view()}, origin)
        else:
            self._send(404, {"error": "not found"}, origin)

    def do_POST(self):
        origin = self._guard()
        if not origin:
            return
        # application/json forces a CORS preflight, which only the page passes.
        if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            return self._send(415, {"error": "expected application/json"}, origin)
        length = min(int(self.headers.get("Content-Length") or 0), 4096)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self._send(400, {"error": "invalid JSON"}, origin)
        if self.path == "/api/run":
            error = start("break", str(body.get("scenario", "")))
        elif self.path == "/api/reset":
            error = start("reset")
        else:
            return self._send(404, {"error": "not found"}, origin)
        if error == "busy":
            return self._send(409, {"error": "another job is running", "job": job_view()}, origin)
        if error:
            return self._send(400, {"error": error}, origin)
        self._send(202, {"job": job_view()}, origin)

    def log_message(self, *args):
        pass


def shutdown(*_):
    with _lock:
        proc = _child
    if proc:
        _kill(proc, "runner stopped")
    sys.exit(0)


def main():
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"runner: listening on http://127.0.0.1:{PORT} for the page at http://127.0.0.1:{VIZ_PORT}", flush=True)
    print("runner: leave this running; Ctrl-C stops it and any job in progress", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
