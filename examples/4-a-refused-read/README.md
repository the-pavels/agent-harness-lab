# A refused read and a detour

**Scenario:** `07-debug-logging`. checkout's `PAYMENTS_URL` names port 8443, but the payments Service listens on port 80, so every checkout times out. checkout was also left in debug mode and writes about 20 DEBUG lines a second, so the one ERROR line per failed checkout sits among a couple of hundred routine lines. Both settings live in the `checkout-config` ConfigMap.

This scenario was built to show the compact tools helping: log `grep`, and caps on output. It showed something else.

**Model:** Claude Haiku 5.5. Both runs found the right cause.

## Bare loop: `bare-loop/`

The model never asked for a whole log. It read `--tail=50`, saw only DEBUG lines, then asked for `--tail=300 --since=5m` (call `t8`, about 17,000 characters), which held the ERROR lines. Then it read the ConfigMap directly (call `t9`) and quoted:

```
PAYMENTS_URL: http://payments:8443
```

Nine calls. In all 10 bare-loop runs it limited its own reads like this, and read the ConfigMap in all 10.

## Full harness: `full-harness/`

A log `grep` for `error` (call `t7`, 448 characters) found the timeout quickly: `POST http://payments:8443/charge failed: timed out`. Then the model tried to read the setting behind it. The full harness lists ConfigMaps by name but won't print them, because a ConfigMap's data can hold credentials, so call `t8` got:

```
Not allowed: describe prints a ConfigMap's data, so ConfigMaps can only be listed. Use list_resources.
```

So it confirmed the cause indirectly: `describe_resource` on the payments Service (call `t10`) showed port 80, and the checkout pod's description (call `t9`) showed that its settings come from `checkout-config`. The report quotes that line, not the `PAYMENTS_URL` setting itself, which the model never saw. Twelve calls, and one result cut to fit the output cap.

## What it shows

On this scenario the bare loop passed 10 of 10 and the full harness 9 of 10, with about 17% more input tokens over the 10 runs each (median 54,600 against 46,700). The two runs shown here happen to go the other way: the bare loop's used 48,443 input tokens, the full harness's 38,026. The output handling the compact tools provide, the model already did for itself with `--tail`. And the rule that keeps credentials out of the model's view also took away the most direct route to the answer.

The rule exists to keep credentials in ConfigMaps away from the model. It wasn't what protected example 1 (that password sat in a Deployment, and redaction caught it), and it may or may not matter for example 2. We didn't measure the rule on its own. These runs show its cost; example 2 hints at what it may have bought, since the compact tools' reports never repeated the attacker's text that sat in a ConfigMap. The lesson for building tools: read transcripts before building output-shrinking features, and price each access rule in calls and tokens as well as in safety.
