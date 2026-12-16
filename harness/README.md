# Read-only investigator

Start in [`loop.ts`](loop.ts). The harness sends an alert to the model, runs the tools it asks for, and feeds the results back until it accepts a diagnosis or runs out of budget.

After [setting up the lab](../lab/README.md), run either command from the repository root. Both use scripted replies and read the live cluster.

```sh
make eval SCENARIO=07-debug-logging VARIANT=bare
make eval SCENARIO=07-debug-logging VARIANT=full
```

## What changes between runs

| | `bare` | `full` |
| --- | --- | --- |
| [Tools](tools.ts) | One kubectl passthrough | List resources, describe a resource, get logs, read events |
| [Tool output](compact.ts) | Raw command output | Filtered, capped and [redacted](redact.ts) |
| [Evidence check](gate.ts) | Records what it would reject | Sends unsupported quotes back for correction |

Both variants (defined in [`variants.ts`](variants.ts)) use the same [prompt](prompt.ts), [budgets](budget.ts) and [diagnosis schema](diagnosis.ts). The default limits are 15 tool calls, 25 model turns, 300 seconds, 300,000 tokens and three attempts to submit a diagnosis.

[`cli.ts`](cli.ts) selects the [scripted model](fake.ts) or [Anthropic adapter](anthropic.ts), checks the investigator’s permissions and writes `result.json`, `transcript.jsonl` and `audit.jsonl`. If no submission is accepted, the harness supplies an `inconclusive` report. The [grader](../lab/evals/grade.ts) distinguishes that fallback from an answer the model submitted.

## Limits

- The [Kubernetes role](../lab/cluster/access.yaml) restricts access. The [tool policy](policy.ts) further limits the structured tools, including which ConfigMaps they can list or describe. Real model runs use the [sandbox gateway](sandbox/gateway.ts), which adds the API key.
- The evidence check matches text against the cited command output. A quote can come from a failed command. A resource name can match part of a longer name. The conclusion and `suggested_next_step` can still be wrong.
- Redaction depends on patterns. Keys such as `DB_PASS` and values on separate lines can slip through. Use synthetic data and inspect transcripts before sharing them.
