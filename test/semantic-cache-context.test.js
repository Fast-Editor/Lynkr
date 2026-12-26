const assert = require("node:assert");
const { describe, it, beforeEach } = require("node:test");
const { SemanticCache } = require("../src/cache/semantic");

const FOLLOW_UP = "Please explain that in more detail";
const QUESTION = "What does this function return for 3?";

const user = (content) => ({ role: "user", content });
const chat = (topic, last = FOLLOW_UP) => [
  user(topic),
  { role: "assistant", content: `Here is what I know: ${topic}` },
  user(last),
];
const code = (expression) => user(
  "```js\n" + `function f(x) { return ${expression}; } // used for the chart in the page footer` +
  "\n```\n\n" + QUESTION
);
const toolResult = (output) => [
  user("Which tests fail in this project?"),
  { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
  user([{ type: "tool_result", tool_use_id: "t1", content: output }, { type: "text", text: FOLLOW_UP }]),
];

describe("semantic cache context", () => {
  let cache;
  beforeEach(() => {
    cache = new SemanticCache({ enabled: true, similarityThreshold: 0.95 });
  });

  async function hits(first, second, firstSystem, secondSystem) {
    const answer = { id: "msg_1", content: [{ type: "text", text: "first answer" }] };
    await cache.store(await cache.lookup(first, firstSystem), answer);
    return (await cache.lookup(second, secondSystem)).hit;
  }

  it("does not answer from another conversation", async () => {
    assert.strictEqual(await hits(chat("How do backups work?"), chat("What is a vector database?")), false);
  });

  it("does not answer for other code in the same message", async () => {
    assert.strictEqual(await hits([code("x + 1")], [code("x * 100")]), false);
  });

  it("does not answer for another tool result", async () => {
    assert.strictEqual(await hits(toolResult("2 failed"), toolResult("9 passed")), false);
  });

  it("does not answer for another system prompt", async () => {
    assert.strictEqual(await hits([user(FOLLOW_UP)], [user(FOLLOW_UP)], "Answer in French.", "Answer in German."), false);
  });

  it("still answers a repeated request", async () => {
    const parts = [{ type: "text", text: FOLLOW_UP }];
    for (const messages of [chat("How do backups work?"), chat("How do backups work?", parts), [code("x + 1")], toolResult("2 failed")]) {
      cache.clear();
      assert.strictEqual(await hits(messages, structuredClone(messages), "Be brief.", "Be brief."), true);
    }
  });

  it("still answers a similar prompt in the same conversation", async () => {
    const similar = chat("How do backups work?", FOLLOW_UP.toLowerCase());
    assert.strictEqual(await hits(chat("How do backups work?"), similar), true);
  });
});
