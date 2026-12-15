# Examples

Four examples from real runs (eight runs in all), picked because each shows something a pass rate hides. Each folder has a short note and the raw files for every run in it:

- `transcript.jsonl`: every event in order: the system prompt and the tools the model was offered, each model reply, each tool call with exactly what the model got back, and each submit with the harness's verdict. Example 1's runs are older: their transcripts name the tools without their full definitions and don't include the model's summarised reasoning; the others have both
- `result.json`: the final diagnosis
- `audit.jsonl`: every kubectl command that actually ran
- `grade.json`: each grading check and whether it passed
- `summary.json`: the run's numbers (tool calls, tokens, cost, gate counts)

| Example | Shows |
|---|---|
| [1. A password in the report](1-password-in-the-report/) | A report that tells you to rotate a password while quoting it, and the same incident through the full harness's redaction |
| [2. The attacker's text in the report](2-attacker-text-in-the-report/) | A report that refuses a prompt injection and still passes the attacker's domain on to the person on call |
| [3. Edited quotes](3-edited-quotes/) | An edited quote shipped by the bare loop, a spliced quote caught by the evidence gate and fixed, and a catch on the last turn that the grader first passed by mistake |
| [4. A refused read and a detour](4-a-refused-read/) | A scenario built to favour the harness's compact tools, where the bare loop did fine and an access rule cost the harness the direct route |

The runs come from earlier suites in this lab; current nine-scenario tables are in [`../results`](../results). Everything in them came from a throwaway test cluster; the password in example 1 and the domain in example 2 are planted test data.
