const assert = require("node:assert");
const { describe, it } = require("node:test");
const { extractToolCallsFromText } = require("../src/clients/xml-tool-extractor");

function extract(text) {
  const { toolCalls, cleanedText } = extractToolCallsFromText(text);
  return {
    calls: toolCalls.map(({ function: fn }) => [fn.name, JSON.parse(fn.arguments)]),
    cleanedText,
  };
}

describe("Mistral tool calls in text", () => {
  it("reads a list with one flat call", () => {
    assert.deepStrictEqual(extract('Reading. [TOOL_CALLS] [{"name":"Read","arguments":{"path":"a"}}]'), {
      calls: [["Read", { path: "a" }]],
      cleanedText: "Reading.",
    });
  });

  it("reads arguments that hold a list or a closing bracket", () => {
    const first = { paths: ["a", "b"], range: [[1, 2]] };
    const second = { command: 'echo "${a[0]}" ]' };
    const list = JSON.stringify([{ name: "Read", arguments: first }, { name: "Bash", arguments: second }]);
    assert.deepStrictEqual(extract(`[TOOL_CALLS]${list}</s>`), {
      calls: [["Read", first], ["Bash", second]],
      cleanedText: "</s>",
    });
  });

  it("reads the name[ARGS] form", () => {
    const text = '[TOOL_CALLS]Read[ARGS]{"path": "a[1].txt"}[TOOL_CALLS]Bash[CALL_ID]abc123def[ARGS]{"command": "echo }"}';
    assert.deepStrictEqual(extract(text), {
      calls: [["Read", { path: "a[1].txt" }], ["Bash", { command: "echo }" }]],
      cleanedText: null,
    });
  });

  it("keeps an incomplete call as text", () => {
    const text = '[TOOL_CALLS][{"name":"Read","arguments":{"paths":["a"]';
    assert.deepStrictEqual(extract(text), { calls: [], cleanedText: text });
  });
});
