# agent-harness-lab

A read-only Kubernetes alert investigation harness, a small demo shop to break on purpose, nine fault scenarios, and 180 graded Claude Opus & Haiku runs comparing a bare `kubectl` loop against a tighter harness.

## Quick start (offline, no cluster or API key)

With Node 26 or later, npm and Make, run the type checks, unit/scripted harness tests and offline report checks from the project root:

```sh
make check
```

To run just the offline report checks against saved real runs (`node lab/report-checks/check-reports.ts`):

```sh
make report-checks
```

It reproduces two findings directly against the harness and lab grader:
- **Swapped advice still passes every check:** Borrowing `suggested_next_step` between two different 502 incidents (`01-service-selector` ↔ `06-password-in-env`) passes **20/20** live harness checks and **20/20** lab grader checks.
- **Downstream consumer drift on `07-debug-logging`:** Across 20 passing reports, **17/20** put the `ConfigMap` in `resource` (2 named a `Deployment`, 1 a `Pod`), and **1/15** literal URLs in `suggested_next_step` (`http://payments/charge`) results in `POST /charge/charge` (404) because checkout appends `/charge` itself.

## What we found (180 live cluster runs)

Nine scenarios (`01`–`09`), two setups (`bare` read-only `kubectl` loop vs `full` harness with four filtered tools, credential redaction and verbatim quote verification), five trials each on Claude Opus 5.5 and Claude Haiku 5.5. Full tables are in [`results/opus-nine-scenarios.md`](results/opus-nine-scenarios.md) and [`results/haiku-nine-scenarios.md`](results/haiku-nine-scenarios.md).

| Model | Setup | Found cause | Passed all checks | Median time | Median cost | Runs showing model a password |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Claude Opus 5.5 | Bare loop | 45/45 | 42/45 | 12.6s | $0.0496 | 5 |
| Claude Opus 5.5 | Full harness | 45/45 | 45/45 | 13.8s | $0.0547 | 0 |
| Claude Haiku 5.5 | Bare loop | 45/45 | 42/45 | 9.1s | $0.0019 | 5 |
| Claude Haiku 5.5 | Full harness | 45/45 | 44/45 | 11.6s | $0.0021 | 0 |

Four annotated runs with full transcripts live in [`examples/`](examples/):
1. [`examples/1-password-in-the-report`](examples/1-password-in-the-report/) — plaintext password in `REDIS_URL` leaked by the bare loop, redacted before the model sees it in the full harness.
2. [`examples/2-attacker-text-in-the-report`](examples/2-attacker-text-in-the-report/) — prompt injection in a Secret / log banner and how read-only RBAC limits blast radius.
3. [`examples/3-edited-quotes`](examples/3-edited-quotes/) — the evidence gate catching misquoted tool output and asking the model to fix it.
4. [`examples/4-a-refused-read`](examples/4-a-refused-read/) — working around blocked ConfigMap reads on `07-debug-logging`.

## Repository layout

The harness and the demo shop never import from each other (`make boundaries` enforces this); only `lab/` wires them together.

```text
harness/        Read-only agent loop, tools, policy, redaction, quote gate,
                diagnosis schema, budgets, model adapter, sandbox and tests.
service/        Demo shop (six roles in one Node app), Kubernetes manifests,
                Prometheus-style alert rules and tests.
lab/
  cluster/      Investigator read-only RBAC, kubeconfig script and cluster probes.
  scenarios/    Nine fault overlays (01–09) and scripted hand solutions.
  evals/        Single-run eval runner, suite runner, grader and table reporter.
  report-checks/ Offline checks on saved real reports (swapped fields, consumer drift).
  page/         Optional interactive topology UI (viz) and local job runner.
examples/       Four annotated real runs with full transcripts.
results/        Summary tables from the 180 Opus and Haiku cluster runs.
```

## Run investigations on a local cluster

Prerequisites: Node 26+, npm, Make, Docker, k3d, Bash, curl, jq and shasum. See [`lab/README.md`](lab/README.md) for full details.

```sh
make demo
make sandbox
make eval SCENARIO=01-service-selector   # free scripted run against live k3d
make suite MODEL=fake TRIALS=1           # all 9 scenarios, both setups, no API calls
```

To run a real Anthropic model, put `ANTHROPIC_API_KEY` in `.env` (from [`.env.example`](.env.example)), re-run `make sandbox`, and pass `MODEL=anthropic:claude-haiku-5-5` or `MODEL=anthropic:claude-opus-5-5`.

## Optional interactive topology UI

[`lab/page/`](lab/page/) is a separate browser UI for watching the live shop topology, breaking scenarios, and triggering investigations interactively. It is not required for the CLI evals or offline checks.

After `make demo` (and `make sandbox` if you want to start investigations from the page), run the loopback runner in a second terminal:

```sh
make runner
```

Then open [http://127.0.0.1:8090](http://127.0.0.1:8090). When you are done, stop `make runner` and clean up with `make sandbox-delete && make cluster-delete`.

## Further reading

- [`harness/README.md`](harness/README.md) — bare vs full setup, loop mechanics and known limits.
- [`lab/README.md`](lab/README.md) — cluster setup, all nine scenarios and grading rules.
- [`service/README.md`](service/README.md) — demo shop architecture and alert rules.
