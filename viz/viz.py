"""Live topology of one namespace, read from the Kubernetes API only.

Runs in its own namespace as a ServiceAccount bound to `view` in the watched
namespace. It never sends traffic to the app, so whether it runs has no effect
on the logs and events the investigator reads.

Graph edges come from the `shop.test/depends-on` annotation on each workload.
An edge's colour is the number of ready endpoints behind the target's Service,
which is what a caller using http://<target> actually reaches.
"""
import json
import os
import signal
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

NAMESPACE = os.environ.get("WATCH_NAMESPACE", "shop")
PORT = int(os.environ.get("PORT", "8080"))
POLL_SECONDS = float(os.environ.get("POLL_SECONDS", "2"))
DEPENDS_ON = "shop.test/depends-on"
SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount"
API = "https://kubernetes.default.svc"
INDEX = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static", "index.html")

SEVERITY = {"ok": 0, "unknown": 1, "warn": 2, "bad": 3}
TRANSIENT = {"ContainerCreating", "PodInitializing"}

_state = {"ok": False, "error": "starting up", "namespace": NAMESPACE, "updated": None}


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def api_get(path):
    with open(os.path.join(SA_DIR, "token")) as f:  # re-read every call: the token rotates
        token = f.read().strip()
    request = urllib.request.Request(
        API + path, headers={"Authorization": "Bearer " + token, "Accept": "application/json"}
    )
    tls = ssl.create_default_context(cafile=os.path.join(SA_DIR, "ca.crt"))
    try:
        with urllib.request.urlopen(request, context=tls, timeout=5) as response:
            return json.load(response)
    except urllib.error.HTTPError as e:
        raise ApiError(e.code, f"GET {path} returned {e.code}") from None
    except (urllib.error.URLError, OSError) as e:
        raise ApiError(None, f"Kubernetes API unreachable: {getattr(e, 'reason', e)}") from None


def matches(selector, labels):
    return bool(selector) and all(labels.get(k) == v for k, v in selector.items())


def pod_view(p):
    meta, status = p["metadata"], p.get("status", {})
    containers = status.get("containerStatuses") or []
    conditions = {c["type"]: c for c in status.get("conditions", [])}
    view = {
        "name": meta["name"],
        "node": p["spec"].get("nodeName"),
        "ready": conditions.get("Ready", {}).get("status") == "True",
        "restarts": sum(c.get("restartCount", 0) for c in containers),
        "state": "ok",
        "reason": "Running",
        "message": "",
        "last_exit": None,
    }
    for c in containers:
        last = c.get("lastState", {}).get("terminated")
        if last:
            view["last_exit"] = f"{last.get('reason', 'Error')} (exit {last.get('exitCode')})"

    waiting = next((c["state"]["waiting"] for c in containers if c.get("state", {}).get("waiting")), None)
    scheduled = conditions.get("PodScheduled", {})
    phase = status.get("phase", "Unknown")
    if meta.get("deletionTimestamp"):
        view.update(state="unknown", reason="Terminating")
    elif waiting:
        reason = waiting.get("reason", "Waiting")
        view.update(state="warn" if reason in TRANSIENT else "bad", reason=reason, message=waiting.get("message", ""))
    elif scheduled.get("status") == "False":
        view.update(state="bad", reason=scheduled.get("reason") or "Unschedulable", message=scheduled.get("message", ""))
    elif phase == "Failed":
        view.update(state="bad", reason=status.get("reason") or "Failed", message=status.get("message", ""))
    elif phase != "Running":
        view.update(state="warn", reason=phase)
    elif not view["ready"]:
        view.update(state="warn", reason="NotReady", message=conditions.get("Ready", {}).get("message", ""))
    elif view["restarts"]:
        view.update(state="warn", reason=f"Restarted {view['restarts']}x")
    return view


def summarize(desired, ready, pods, services, claims):
    """Return (health, reason) for one workload."""
    if desired == 0:
        return "unknown", "scaled to 0"
    problems = []
    for c in claims:
        if c["phase"] != "Bound":
            problems.append(("bad", f"PVC {c['name']} is {c['phase']}"))
    worst = max(pods, key=lambda p: SEVERITY[p["state"]], default=None)
    if worst and worst["state"] != "ok":
        text = worst["reason"]
        if worst["last_exit"] and worst["state"] == "bad":
            text += f", last exit {worst['last_exit']}"
        # A failing pod is an outage only if nothing else is serving (for
        # example a stuck rollout next to healthy old pods is "degraded").
        severity = "warn" if worst["state"] == "bad" and ready else worst["state"]
        problems.append((severity, text))
    pod_problem = bool(problems)
    for s in services:
        if not s["selects_workload"]:
            problems.append(("bad", f"Service {s['name']} selects none of its pods"))
        elif s["ready_endpoints"] == 0:
            # A consequence when pods are failing (the card's Service row
            # shows it); the cause only when the pods look fine.
            problems.append(("bad", "no ready endpoints" if pod_problem else f"Service {s['name']} has no ready endpoints"))
    if ready < desired and not problems:
        problems.append(("warn" if ready else "bad", f"{ready}/{desired} pods ready"))
    if not problems:
        return "ok", "healthy"
    severity = max(SEVERITY[p[0]] for p in problems)
    health = next(h for h, s in SEVERITY.items() if s == severity)
    reasons = [text for _, text in problems if text != "no ready endpoints"]
    return health, "; ".join(reasons[:2]) or "no ready endpoints"


def workload_view(obj, kind, raw, ready_endpoints):
    meta, spec = obj["metadata"], obj["spec"]
    name = meta["name"]
    template = spec["template"]
    template_labels = template["metadata"].get("labels", {})
    selector = spec["selector"].get("matchLabels", {})
    pods = sorted(
        (pod_view(p) for p in raw["pods"] if matches(selector, p["metadata"].get("labels", {}))),
        key=lambda p: p["name"],
    )
    desired = spec.get("replicas", 1)
    ready = sum(p["ready"] for p in pods)

    # A Service belongs to the workload if its selector matches the pod
    # template, or if it has the workload's name (so a selector typo still
    # shows up on the right card, flagged).
    services = []
    for s in raw["services"]:
        svc_name, svc_selector = s["metadata"]["name"], s["spec"].get("selector") or {}
        selects = matches(svc_selector, template_labels)
        if selects or svc_name == name:
            services.append({
                "name": svc_name,
                "ports": [p.get("port") for p in s["spec"].get("ports", [])],
                "selector": svc_selector,
                "selects_workload": selects,
                "ready_endpoints": ready_endpoints.get(svc_name, 0),
            })

    claim_names = {v["persistentVolumeClaim"]["claimName"] for v in template["spec"].get("volumes", []) if "persistentVolumeClaim" in v}
    prefixes = [f"{t['metadata']['name']}-{name}-" for t in spec.get("volumeClaimTemplates", [])]
    claims = [
        {"name": c["metadata"]["name"], "phase": c.get("status", {}).get("phase", "Unknown"),
         "storage_class": c["spec"].get("storageClassName")}
        for c in raw["pvcs"]
        if c["metadata"]["name"] in claim_names or any(c["metadata"]["name"].startswith(p) for p in prefixes)
    ]

    health, reason = summarize(desired, ready, pods, services, claims)
    depends = meta.get("annotations", {}).get(DEPENDS_ON, "")
    return {
        "name": name,
        "kind": kind,
        "desired": desired,
        "ready": ready,
        "health": health,
        "reason": reason,
        "depends_on": [d.strip() for d in depends.split(",") if d.strip()],
        "images": [c["image"] for c in template["spec"]["containers"]],
        "pods": pods,
        "services": services,
        "claims": claims,
    }


def owner_of(object_name, workload_names):
    """Best-effort: which workload an event's object belongs to (pod, ReplicaSet, PVC...)."""
    best = None
    for n in workload_names:
        if object_name == n or object_name.startswith(n + "-") or f"-{n}-" in object_name:
            if best is None or len(n) > len(best):
                best = n
    return best


def build(raw):
    ready_endpoints = {}
    for s in raw["slices"]:
        svc = s["metadata"].get("labels", {}).get("kubernetes.io/service-name")
        if svc:
            ready_endpoints[svc] = ready_endpoints.get(svc, 0) + sum(
                len(ep.get("addresses", []))
                for ep in s.get("endpoints") or []
                if ep.get("conditions", {}).get("ready") is not False
            )

    workloads = [
        workload_view(obj, kind, raw, ready_endpoints)
        for kind, key in (("Deployment", "deployments"), ("StatefulSet", "statefulsets"))
        for obj in raw[key]
    ]
    workloads.sort(key=lambda w: w["name"])
    service_names = {s["metadata"]["name"] for s in raw["services"]}

    edges = []
    for w in workloads:
        for target in w["depends_on"]:
            if target not in service_names:
                edges.append({"from": w["name"], "to": target, "state": "bad", "label": f"no Service {target}"})
                continue
            n = ready_endpoints.get(target, 0)
            edges.append({
                "from": w["name"], "to": target, "state": "ok" if n else "bad",
                "label": f"{n} ready endpoint{'' if n == 1 else 's'}" if n else "no endpoints",
            })

    names = [w["name"] for w in workloads]
    events = []
    for e in raw["events"]:
        if e.get("type") != "Warning":
            continue
        obj = e.get("involvedObject", {})
        events.append({
            "time": e.get("lastTimestamp") or e.get("eventTime") or e["metadata"].get("creationTimestamp"),
            "kind": obj.get("kind"),
            "object": obj.get("name"),
            "reason": e.get("reason"),
            "message": (e.get("message") or "").strip(),
            "count": e.get("count") or (e.get("series") or {}).get("count") or 1,
            "workload": owner_of(obj.get("name", ""), names),
        })
    events.sort(key=lambda e: e["time"] or "", reverse=True)
    return {"workloads": workloads, "edges": edges, "events": events[:40]}


def collect():
    ns = NAMESPACE
    try:
        api_get(f"/api/v1/namespaces/{ns}")
    except ApiError as e:
        if e.status in (403, 404):
            # The viz RoleBinding lives in the namespace, so a missing or
            # freshly reset namespace shows up as 403, not 404.
            raise ApiError(e.status, f"namespace {ns} is missing or being reset (no read access yet)") from None
        raise
    paths = {
        "deployments": f"/apis/apps/v1/namespaces/{ns}/deployments",
        "statefulsets": f"/apis/apps/v1/namespaces/{ns}/statefulsets",
        "pods": f"/api/v1/namespaces/{ns}/pods",
        "services": f"/api/v1/namespaces/{ns}/services",
        "slices": f"/apis/discovery.k8s.io/v1/namespaces/{ns}/endpointslices",
        "pvcs": f"/api/v1/namespaces/{ns}/persistentvolumeclaims",
        "events": f"/api/v1/namespaces/{ns}/events",
    }
    return build({key: api_get(path)["items"] for key, path in paths.items()})


def scenario():
    """The label `make break` writes to a ConfigMap in viz's own namespace, if any."""
    try:
        with open(os.path.join(SA_DIR, "namespace")) as f:
            own = f.read().strip()
        data = api_get(f"/api/v1/namespaces/{own}/configmaps/scenario").get("data", {})
    except (ApiError, OSError):
        return None
    return {"id": data.get("id", ""), "title": data.get("title", ""), "alert": data.get("alert", "").strip()}


def poll_forever():
    global _state
    while True:
        try:
            state = {"ok": True, **collect()}
        except ApiError as e:
            state = {"ok": False, "error": str(e)}
        except Exception as e:  # keep serving whatever the API returns
            state = {"ok": False, "error": f"{type(e).__name__}: {e}"}
        state["scenario"] = scenario()
        state["namespace"] = NAMESPACE
        state["updated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        _state = state
        time.sleep(POLL_SECONDS)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/state":
            # The state names the active scenario, i.e. the answer. The NodePort
            # is reachable from anything on the cluster network, and kubectl
            # (`--server ... get --raw`) cannot send custom headers, so the page
            # sends one and everything else is turned away.
            if self.headers.get("X-Topology-Page") != "1":
                self.send_error(403)
                return
            body, content_type = json.dumps(_state).encode(), "application/json"
        elif path == "/healthz":
            body, content_type = b"ok", "text/plain"
        elif path in ("/", "/index.html"):
            with open(INDEX, "rb") as f:
                body = f.read()
            content_type = "text/html; charset=utf-8"
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    threading.Thread(target=poll_forever, daemon=True).start()
    print(f"viz: watching namespace {NAMESPACE}, serving on :{PORT}", flush=True)
    ThreadingHTTPServer(("", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
