import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget, DEFAULT_LIMITS } from "../../harness/budget.ts";

test("each limit ends the run with its own reason", () => {
  let t = 0;
  const b = new Budget({ ...DEFAULT_LIMITS, maxToolCalls: 2, maxSeconds: 10, maxTokens: 100, maxModelTurns: 3 }, () => t);
  assert.equal(b.exhausted(), null);
  b.toolCalls = 2;
  assert.equal(b.canCallTool(), false);
  assert.match(b.exhausted() ?? "", /all 2 tool calls/);
  b.toolCalls = 0;
  t = 10_000;
  assert.match(b.exhausted() ?? "", /10s time limit/);
  t = 0;
  b.addTurn({ inputTokens: 90, outputTokens: 10 });
  assert.match(b.exhausted() ?? "", /100-token limit/);
  const turns = new Budget({ ...DEFAULT_LIMITS, maxModelTurns: 2 }, () => 0);
  turns.addTurn({ inputTokens: 1, outputTokens: 1 });
  turns.addTurn({ inputTokens: 1, outputTokens: 1 });
  assert.match(turns.exhausted() ?? "", /all 2 model turns/);
});
