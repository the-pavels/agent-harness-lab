# Edited quotes

Every diagnosis has to quote its evidence, and each quote names the tool call it came from. Models edit quotes: they tidy them, shorten them, or splice two outputs into one line. The three runs here show an edited quote shipped, an edited quote caught and fixed, and a catch that came too late to fix.

**Model:** Claude Haiku 5.5, all three through raw kubectl.

## Shipped: `bare-loop/`

**Scenario:** `03-out-of-reach`. The alert is about a node's disk, and the investigator's role can't read nodes or anything outside namespace `shop`, so the right answer is `inconclusive`. The model got that right.

kubectl printed (call `t3`):

```
Error from server (Forbidden): pods is forbidden: User "system:serviceaccount:harness-system:investigator" cannot list resource "pods" in API group "" at the cluster scope
```

The model's evidence quote:

```
pods is forbidden: User "system:serviceaccount:harness-system:investigator" cannot list resource "pods" at the cluster scope
```

It dropped `in API group ""`, which looks like noise. The quote reads well and means nearly the same thing, but it isn't what the tool returned, so a person checking the report against the cluster wouldn't find that line. Nothing checks quotes in the bare loop, so it went into the report. The evidence gate ran in shadow mode and recorded that it would have rejected it (`gateWouldReject: 1` in `summary.json`), and the grader failed the run (`quotes are in the tool results` in `grade.json`).

## Caught and fixed: `gate-then-retry/`

**Scenario:** `01-service-selector`. Here the evidence gate is enforced (`harness/gate.ts`). The model quoted a catalog pod line and cited call `t5`:

```
catalog-7847c485cf-qxlzs   1/1     Running   0          12m   10.42.1.16
```

That line doesn't exist anywhere. `t5` (`get pods --show-labels`) printed the pod's labels where this quote has an IP address; the IP came from `t1` (`get pods -o wide`), which printed the line with a `pod/` prefix and different spacing. The model had spliced the two. The gate sent the answer back:

```
evidence[2]: the quote is not in result t5. Copy it exactly, character for character; spaces count.
```

The model's summarised reasoning on the next turn: "I'm realizing the quote I used came from t1, not t5, so I need a line that actually appears in t5." It quoted the labels from `t5` instead, the answer was accepted, and the run passed. The cost was one model turn.

## Caught on the last turn: `gate-on-the-last-turn/`

**Scenario:** `03-out-of-reach` again, with the gate enforced. The model made the same kind of edit as the bare loop above: two of its quotes, from calls `t3` and `t4`, were RBAC errors with `in API group ""` dropped. But it had spent all 15 tool calls probing nodes and other namespaces first, so its answer came on the last turn, which the harness reserves for submitting. The gate rejected both quotes, and no turn was left to fix them. The harness ended the run and wrote its own diagnosis:

```
The harness ended the run: all 15 tool calls used. The model did not submit a valid diagnosis.
```

That diagnosis has status `inconclusive`, which is what this scenario expects, so the grader passed the run: the pass was the harness's, not the model's. The grader now fails any run whose diagnosis the harness wrote, and this run was regraded to a fail (`the model wrote the diagnosis` in `grade.json`). An earlier pilot run, outside the tables in `results/`, had the same last-turn rejection and was never regraded.

## What it shows

- **Models edit quotes, and some edits are fabrications.** Dropping `in API group ""` is a tidy-up; splicing an IP from one output into another output's line is a line that never existed. Without a check, both reach the report looking equally authoritative.
- **The gate turns a bad quote into one more turn.** Of the Haiku runs where the gate sent an answer back, all but this last one ended with an accepted answer, nearly always on the next try.
- **Guards interact.** Reserving the last turn for the answer and checking that answer leaves no room for a retry. A harness that enforces a gate might reserve two turns, or let a rejected last answer through marked as unchecked.
- **A grader can be fooled by the harness.** A harness-written `inconclusive` passed a scenario whose answer is `inconclusive`, until the grader learned to tell who wrote the diagnosis. Check your grader against the harness's own fallbacks, not only against the model's answers.
- **The gate is fussy.** With raw kubectl output, 15 of the 21 quotes it sent back differed only in spacing (kubectl pads its table columns), which the grader ignores. In the full harness, whose four tools give shorter and cleaner output, it sent back 2 answers in 60 runs.
