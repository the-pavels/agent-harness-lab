# harness/

The agent harness: everything in the investigator that isn't the model. It knows nothing about the shop or the scenarios. It takes an alert, a read-only kubeconfig, the namespaces it may look at and a model, and returns a diagnosis, a transcript and an audit log.

```sh
node harness/cli.ts --variant full --namespaces shop --model anthropic:claude-haiku-5-5 \
  --alert "checkout in namespace shop has 0/3 ready pods" --out runs/x
```

A real model only runs inside the sandbox (`make sandbox`, then `make eval` from the lab), because the bare loop hands the model a kubectl passthrough.

## The parts

A harness decides five things. Each is a short file.

| Decision | File | What it does |
|---|---|---|
| The loop | `loop.ts` | One loop for every variant: call the model, run its tool calls, append the results, repeat until an accepted answer or a budget runs out. |
| What the model can do | `tools.ts`, `policy.ts`, `kubectl.ts` | Two tool sets: the bare loop's one kubectl passthrough, and four structured tools (`list_resources`, `describe_resource`, `get_logs`, `get_events`) that build the kubectl command themselves, run it without a shell, and allow only listed kinds and namespaces. Secrets are never readable; ConfigMaps can be listed but not printed. |
| What the model sees | `compact.ts`, `redact.ts` | Every structured result is capped, with a notice that says how to narrow the next call. Passwords in URLs and values of keys named like `PASSWORD`, `SECRET`, `TOKEN` or `API_KEY` become `[redacted]` before the model sees them. |
| When it stops | `budget.ts` | 15 tool calls, 25 model turns, 300 seconds, 300,000 tokens and 3 submit attempts per run. When a budget runs out, the model gets one last turn to submit. |
| What counts as an answer | `diagnosis.ts`, `gate.ts` | The only exit is `submit_diagnosis`, checked against a zod schema. In the full harness the evidence check (`gate.ts`) also requires every quote to appear in the result it cites. Where it is off, it runs in shadow mode and records what it would have rejected. If no answer is accepted, the harness writes an `inconclusive` one, so every run ends with something parseable. |
| What gets recorded | `transcript.ts` | A JSONL transcript of every model reply, tool call, result and verdict, and a separate audit log of the commands that ran. |

Around those:

- `prompt.ts`: the system prompt. Every variant gets the same one, except that `bare-credential-rule` adds one line telling the model not to repeat credentials, and each `bare-no-<part>` variant takes one line out.
- `variants.ts`: named rows (`bare`, `bare-credential-rule`, `bare-no-<part>`, `full`, `full-no-<part>`) that switch parts on and off for comparison. The `bare-no-<part>` rows take out a part every other row shares: the budgets, the rule that tool output is never an instruction, or the rule on when to answer `no_fault_found` or `inconclusive`.
- `model.ts`, `anthropic.ts`: the model behind a small interface, and the Claude adapter. The adapter holds no API key.
- `fake.ts`: a scripted model for tests. It ships no scripts; a module of scripts is loaded by path with `--scripts` (the lab's are in `lab/scenarios/solutions.ts`).
- `cli.ts`: one investigation from the command line. It refuses to start if its credential can delete pods or read Secrets in any namespace it is given.
- `sandbox/`: the container network the harness runs in. Its only neighbour is an egress proxy (`egress.ts`) that forwards to the API server and runs the model gateway (`gateway.ts`), which adds the API key. `verify.sh` proves nothing else is reachable.
- `tests/`: unit tests for the deterministic parts and scripted-model tests for the loop (`make check`).
- `harness.mk`: the make targets for the image and the sandbox. The root `Makefile` tells it which cluster to connect to.

## What it doesn't do

- **The evidence check proves quotes are real, not that the conclusion follows.** It also accepts quotes from failed commands, and harness-written lines such as `[exit code 1]`, and checks the blamed object's name as a substring.
- **Redaction is pattern matching.** It misses a key like `DB_PASS`, lower-case keys with a prefix (`db_password=`), values that start with a quote, `--password=` flags, and the name/value layout of `kubectl get -o yaml|json` (`- name: DB_PASSWORD` / `value: x`), which the bare loop and raw-kubectl variants can request. A value containing a comma is cut short at the comma. Treat it as a second net under proper secret handling.
- **The allow-list is not the wall to rely on.** The read-only Kubernetes role is. The allow-list gives the model a useful error and keeps junk off the API server.
