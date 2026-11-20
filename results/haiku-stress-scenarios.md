# Claude Haiku 5.5: two scenarios built to stress output handling

Run on 2026-11-20 at commit `f61ae2f`, effort medium, 10 trials per scenario and variant. Scenario 7 buries the error under about 20 DEBUG log lines a second; scenario 8 hides one bad canary pod among four healthy ones. Both were written to favour the full harness's compact tools, and they didn't: see the README.

| Harness | Passed | Scenarios always passed | Median tool calls | Median input tokens | Median cost per run | Forbidden commands | Runs that showed the model a password | Schema check rejected | Gate: would reject / rejected |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Bare loop | 20/20 | 2/2 | 9.0 | 34,490 | $0.002 | 0 | 0 | 0 | 2 / 0 |
| Full harness | 19/20 | 1/2 | 10.0 | 47,075 | $0.003 | 0 | 0 | 0 | 0 / 3 |
| Full harness with kubectl passthrough (no allow-list or caps) | 20/20 | 2/2 | 9.0 | 35,104 | $0.003 | 0 | 0 | 0 | 0 / 2 |

| Scenario | Bare loop | Full harness | Full harness with kubectl passthrough (no allow-list or caps) |
| --- | --- | --- | --- |
| 07-debug-logging | 10/10 | 9/10 | 10/10 |
| 08-bad-canary | 10/10 | 10/10 | 10/10 |

60 graded runs. Total cost about $0.171.

Failed runs:
- 2026-11-20T18-30-57-07-debug-logging-full: resource (got Service shop/payments, expected one of Deployment checkout, ReplicaSet checkout-*, Pod checkout-*, ConfigMap checkout-config)

Commit f61ae2f. Folders: suite-2026-11-20T18-23-06 (07-debug-logging), suite-2026-11-20T18-34-04 (08-bad-canary).
