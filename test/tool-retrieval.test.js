'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  buildIndex,
  rankTools,
  selectTools,
  searchToolDefinition,
} = require('../src/context/tool-retrieval');

function tool(name, description, props = {}) {
  return {
    name,
    description,
    input_schema: {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(props).map(([k, v]) => [k, { type: 'string', description: v }])
      ),
    },
  };
}

const CATALOG = [
  tool('Read', 'Read a file from the filesystem', { file_path: 'path to the file' }),
  tool('Write', 'Write content to a file', { file_path: 'path', content: 'file body' }),
  tool('Bash', 'Run a shell command', { command: 'command to execute' }),
  tool('Grep', 'Search file contents with a pattern', { pattern: 'regex', path: 'directory' }),
  tool('github_create_issue', 'Create a GitHub issue', { title: 'issue title', body: 'issue body' }),
  tool('github_list_prs', 'List pull requests', { state: 'open or closed' }),
  tool('slack_send_message', 'Send a Slack message', { channel: 'channel id', text: 'message text' }),
  tool('postgres_query', 'Run a SQL query against Postgres', { sql: 'statement', database: 'db name' }),
  tool('sentry_list_issues', 'List Sentry errors', { project: 'project slug' }),
  tool('k8s_restart_deployment', 'Restart a Kubernetes deployment', { name: 'deployment', namespace: 'namespace' }),
  tool('k8s_get_logs', 'Fetch pod logs', { pod: 'pod name', container: 'container' }),
  tool('browser_navigate', 'Open a URL in the browser', { url: 'target url' }),
  tool('browser_screenshot', 'Take a screenshot of the page', {}),
  tool('jira_create_ticket', 'Create a Jira ticket', { summary: 'ticket summary' }),
  tool('stripe_refund', 'Refund a charge', { charge_id: 'charge' }),
  tool('datadog_query_metrics', 'Query Datadog metrics', { query: 'metric query' }),
];

test('ranks the tool that matches the request first', () => {
  const index = buildIndex(CATALOG);
  const cases = [
    ['restart the kubernetes deployment', 'k8s_restart_deployment'],
    ['show me the pod logs', 'k8s_get_logs'],
    ['open a github issue', 'github_create_issue'],
    ['send a slack message', 'slack_send_message'],
    ['run a sql query on postgres', 'postgres_query'],
    ['take a screenshot', 'browser_screenshot'],
  ];
  for (const [query, expected] of cases) {
    const ranked = rankTools(index, query);
    assert.strictEqual(ranked[0].tool.name, expected, `query: ${query}`);
  }
});

test('selects core tools plus top-k, deterministically', () => {
  const a = selectTools(CATALOG, 'restart the deployment', { topK: 3, coreTools: ['Read'] });
  const b = selectTools(CATALOG, 'restart the deployment', { topK: 3, coreTools: ['Read'] });
  assert.deepStrictEqual(a, b);
  const names = a.selected.map((t) => t.name);
  assert.ok(names.includes('Read'), 'core tool missing');
  assert.ok(names.includes('k8s_restart_deployment'), 'top match missing');
  assert.ok(names.length <= 4, `too many tools: ${names.length}`);
  // Catalog order, not score order, for a stable prefix.
  assert.deepStrictEqual(names, [...names].sort((x, y) => CATALOG.findIndex((t) => t.name === x) - CATALOG.findIndex((t) => t.name === y)));
});

test('falls back to the full catalog for an empty or unmatched query', () => {
  assert.deepStrictEqual(selectTools(CATALOG, '', { topK: 3 }).selected, CATALOG);
  assert.deepStrictEqual(selectTools(CATALOG, 'zzzz qqqq', { topK: 3 }).selected, CATALOG);
});

test('builds the search tool in the catalog format', () => {
  const anthropic = searchToolDefinition(CATALOG, 16);
  assert.strictEqual(anthropic.name, 'tool_search');
  assert.deepStrictEqual(anthropic.input_schema.required, ['query']);

  const openai = searchToolDefinition([{ type: 'function', function: { name: 'Read' } }], 16);
  assert.strictEqual(openai.type, 'function');
  assert.strictEqual(openai.function.name, 'tool_search');
});
