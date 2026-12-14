'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  canResolveAll,
  resolve,
  applyInitialDisclosure,
  lastUserText,
} = require('../src/tools/tool-search-exec');

const catalog = [
  { name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: {} } },
  { name: 'Bash', description: 'Run a shell command', input_schema: { type: 'object', properties: {} } },
  { name: 'github_create_issue', description: 'Create a GitHub issue', input_schema: { type: 'object', properties: {} } },
  { name: 'slack_send_message', description: 'Send a Slack message', input_schema: { type: 'object', properties: {} } },
  { name: 'k8s_restart_deployment', description: 'Restart a Kubernetes deployment', input_schema: { type: 'object', properties: {} } },
  { name: 'postgres_query', description: 'Run a SQL query', input_schema: { type: 'object', properties: {} } },
];

const searchCall = (id, query) => ({
  id,
  function: { name: 'tool_search', arguments: JSON.stringify({ query }) },
});

test('only resolves batches made entirely of tool_search calls', () => {
  assert.strictEqual(canResolveAll([searchCall('a', 'x')], catalog), true);
  assert.strictEqual(canResolveAll([searchCall('a', 'x')], []), false);
  assert.strictEqual(
    canResolveAll([searchCall('a', 'x'), { id: 'b', function: { name: 'Bash' } }], catalog),
    false
  );
});

test('loads matching schemas into the tool list and appends the turns', () => {
  const tools = [catalog[0]];
  const messages = [{ role: 'user', content: 'restart the deployment' }];
  const { loaded } = resolve([searchCall('call_1', 'restart kubernetes deployment')], messages, catalog, {
    tools,
    topK: 2,
  });

  assert.ok(loaded.includes('k8s_restart_deployment'), `loaded: ${loaded}`);
  assert.ok(tools.some((t) => t.name === 'k8s_restart_deployment'));

  assert.strictEqual(messages.length, 3);
  assert.strictEqual(messages[1].role, 'assistant');
  assert.strictEqual(messages[1].content[0].type, 'tool_use');
  assert.strictEqual(messages[1].content[0].id, 'call_1');
  assert.strictEqual(messages[2].role, 'user');
  assert.strictEqual(messages[2].content[0].type, 'tool_result');
  assert.strictEqual(messages[2].content[0].tool_use_id, 'call_1');
  assert.match(messages[2].content[0].content, /k8s_restart_deployment/);
});

test('does not append a schema twice', () => {
  const tools = [catalog[0]];
  const messages = [];
  resolve([searchCall('c1', 'github issue')], messages, catalog, { tools, topK: 3 });
  const before = tools.length;
  resolve([searchCall('c2', 'github issue')], messages, catalog, { tools, topK: 3 });
  assert.strictEqual(tools.length, before, 'duplicate schema loaded');
});

test('initial disclosure keeps core tools, adds tool_search, stores the catalog', () => {
  const payload = {
    tools: catalog.map((t) => ({ ...t })),
    messages: [{ role: 'user', content: 'restart the kubernetes deployment' }],
  };
  const result = applyInitialDisclosure(payload, { topK: 2, coreTools: ['Read'] });

  assert.ok(result);
  assert.strictEqual(payload._toolCatalog.length, catalog.length);
  const names = payload.tools.map((t) => t.name);
  assert.ok(names.includes('Read'), 'core tool missing');
  assert.ok(names.includes('k8s_restart_deployment'), 'top match missing');
  assert.ok(names.includes('tool_search'), 'search tool missing');
  assert.ok(payload.tools.length < catalog.length + 1);

  // Idempotent per payload.
  assert.strictEqual(applyInitialDisclosure(payload, { topK: 2 }), null);
});

test('initial disclosure does nothing without a query or a reduction', () => {
  const empty = { tools: catalog.map((t) => ({ ...t })), messages: [] };
  assert.strictEqual(applyInitialDisclosure(empty, { topK: 2 }), null);

  const tiny = { tools: [catalog[0]], messages: [{ role: 'user', content: 'read a file' }] };
  assert.strictEqual(applyInitialDisclosure(tiny, { topK: 5 }), null);
});

test('finds the last real user text', () => {
  const messages = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'data' }] },
  ];
  assert.strictEqual(lastUserText(messages), 'first');
});
