'use strict';

const assert = require('assert');
const { describe, it } = require('node:test');
const { selectTools, estimateTokens } = require('./tool-disclosure');

// ---------------------------------------------------------------------------
// A realistic 60-tool MCP catalog (15 servers x 4 tools)
// ---------------------------------------------------------------------------

function schema(properties, required = []) {
  return {
    type: 'object',
    properties,
    required,
  };
}

const S = (description) => ({ type: 'string', description });
const N = (description) => ({ type: 'number', description });
const B = (description) => ({ type: 'boolean', description });
const A = (description) => ({ type: 'array', items: { type: 'string' }, description });

function tool(name, description, input_schema) {
  return { name, description, input_schema };
}

const CATALOG = [
  // github
  tool('github_search_code', 'Search code across repositories and organizations. Returns matching files with snippets and line numbers.', schema({ query: S('Search expression or literal code fragment'), repo: S('Repository as owner/name') }, ['query'])),
  tool('github_create_branch', 'Create a new git branch from an existing ref. Use before committing changes or opening a pull request.', schema({ repo: S('Repository as owner/name'), branch: S('New branch name'), from: S('Base ref, default main') }, ['repo', 'branch'])),
  tool('github_create_pull_request', 'Open a pull request from a branch. Sets title, body, reviewers, and target base branch.', schema({ repo: S('Repository as owner/name'), head: S('Source branch'), base: S('Target branch'), title: S('Pull request title'), body: S('Markdown description') }, ['repo', 'head', 'base', 'title'])),
  tool('github_list_issues', 'List issues in a repository with state, labels, assignee, and pagination filters.', schema({ repo: S('Repository as owner/name'), state: S('open, closed, or all'), labels: A('Label filters') }, ['repo'])),
  // slack
  tool('slack_send_message', 'Send a message to a Slack channel or thread. Supports blocks and mentions.', schema({ channel: S('Channel id or name'), text: S('Message text'), thread_ts: S('Thread timestamp for replies') }, ['channel', 'text'])),
  tool('slack_search_messages', 'Search messages across channels using Slack search syntax. Useful for incident history and decisions.', schema({ query: S('Search query'), count: N('Maximum results') }, ['query'])),
  tool('slack_list_channels', 'List public and private channels the bot can access, with topic and member counts.', schema({ limit: N('Maximum channels'), exclude_archived: B('Skip archived channels') })),
  tool('slack_add_reaction', 'Add an emoji reaction to a message, for example to acknowledge an alert.', schema({ channel: S('Channel id'), timestamp: S('Message timestamp'), emoji: S('Emoji name without colons') }, ['channel', 'timestamp', 'emoji'])),
  // postgres
  tool('postgres_query', 'Execute a read-only SQL query against the configured PostgreSQL database and return rows as JSON.', schema({ sql: S('SELECT statement'), limit: N('Row limit') }, ['sql'])),
  tool('postgres_describe_table', 'Describe columns, types, constraints, and indexes of a table.', schema({ schema_name: S('Schema, default public'), table: S('Table name') }, ['table'])),
  tool('postgres_explain_query', 'Run EXPLAIN ANALYZE for a SQL statement and return the query plan with timings.', schema({ sql: S('SQL statement to explain') }, ['sql'])),
  tool('postgres_list_tables', 'List tables and views in a database schema with estimated row counts.', schema({ schema_name: S('Schema, default public') })),
  // sentry
  tool('sentry_list_issues', 'List error issues from Sentry projects filtered by environment, level, and status.', schema({ project: S('Project slug'), environment: S('production or staging'), query: S('Sentry search query') }, ['project'])),
  tool('sentry_get_issue', 'Fetch a Sentry issue with stack trace, tags, and event counts.', schema({ issue_id: S('Issue identifier') }, ['issue_id'])),
  tool('sentry_resolve_issue', 'Mark a Sentry error issue as resolved or ignored.', schema({ issue_id: S('Issue identifier'), status: S('resolved or ignored') }, ['issue_id'])),
  tool('sentry_list_events', 'List recent events for an issue or project with timestamps and release versions.', schema({ issue_id: S('Issue identifier'), limit: N('Maximum events') })),
  // grafana
  tool('grafana_query_metrics', 'Query Prometheus metrics through Grafana and return time series for dashboards or alerting.', schema({ datasource: S('Datasource uid'), expr: S('PromQL expression'), from: S('Start time'), to: S('End time') }, ['expr'])),
  tool('grafana_list_dashboards', 'List Grafana dashboards with titles, folders, and uids.', schema({ query: S('Title search'), folder: S('Folder filter') })),
  tool('grafana_create_alert', 'Create an alert rule on a Grafana dashboard panel with threshold and notification channel.', schema({ dashboard: S('Dashboard uid'), panel: S('Panel id'), condition: S('Alert condition expression') }, ['dashboard', 'condition'])),
  tool('grafana_get_dashboard', 'Fetch a dashboard definition including panels, queries, and templating variables.', schema({ uid: S('Dashboard uid') }, ['uid'])),
  // splunk
  tool('splunk_search_logs', 'Search Splunk indexed logs with SPL and return matching events in the selected time range.', schema({ query: S('SPL search string'), earliest: S('Earliest time'), latest: S('Latest time'), max_results: N('Result cap') }, ['query'])),
  tool('splunk_list_indexes', 'List Splunk indexes with event counts and retention settings.', schema({})),
  tool('splunk_get_saved_search', 'Fetch a saved Splunk search definition by name.', schema({ name: S('Saved search name') }, ['name'])),
  tool('splunk_run_saved_search', 'Run a saved Splunk search and return its results.', schema({ name: S('Saved search name'), trigger: B('Run immediately') }, ['name'])),
  // filesystem
  tool('fs_read_file', 'Read a file from the workspace. Supports line ranges and returns UTF-8 text.', schema({ path: S('Absolute file path'), offset: N('First line'), limit: N('Line count') }, ['path'])),
  tool('fs_write_file', 'Write or overwrite a file in the workspace, creating parent directories as needed.', schema({ path: S('Absolute file path'), content: S('File content') }, ['path', 'content'])),
  tool('fs_list_directory', 'List entries in a directory with type and size.', schema({ path: S('Directory path') }, ['path'])),
  tool('fs_search_files', 'Search files in the workspace by name glob or content pattern.', schema({ pattern: S('Glob or regex pattern'), path: S('Root directory') }, ['pattern'])),
  // browser
  tool('browser_navigate', 'Navigate the headless browser to a URL and wait for the page to load.', schema({ url: S('Destination URL'), wait_until: S('load, domcontentloaded, or networkidle') }, ['url'])),
  tool('browser_screenshot', 'Capture a screenshot of the current page or a specific element and return a PNG image.', schema({ selector: S('CSS selector, optional'), full_page: B('Capture the full scrollable page') })),
  tool('browser_click', 'Click an element on the page identified by a CSS selector or accessible name.', schema({ selector: S('CSS selector'), text: S('Visible text to match') })),
  tool('browser_type', 'Type text into an input field and optionally submit the form.', schema({ selector: S('CSS selector'), text: S('Text to type'), submit: B('Press Enter after typing') }, ['text'])),
  // jira
  tool('jira_create_ticket', 'Create a Jira issue with summary, description, project, and issue type.', schema({ project: S('Project key'), summary: S('Issue summary'), description: S('Issue description'), type: S('Task, Bug, or Story') }, ['project', 'summary'])),
  tool('jira_search_tickets', 'Search Jira issues with JQL and return key fields.', schema({ jql: S('JQL query'), max_results: N('Result cap') }, ['jql'])),
  tool('jira_transition_ticket', 'Move a Jira issue to another workflow status.', schema({ key: S('Issue key'), status: S('Target status') }, ['key', 'status'])),
  tool('jira_add_comment', 'Add a comment to a Jira issue.', schema({ key: S('Issue key'), body: S('Comment text') }, ['key', 'body'])),
  // notion
  tool('notion_search_pages', 'Search Notion pages and databases by title or content.', schema({ query: S('Search text'), page_size: N('Maximum results') }, ['query'])),
  tool('notion_create_page', 'Create a Notion page inside a parent page or database with markdown content.', schema({ parent: S('Parent page id'), title: S('Page title'), content: S('Markdown body') }, ['parent', 'title'])),
  tool('notion_update_page', 'Update properties or append blocks to an existing Notion page.', schema({ page_id: S('Page id'), content: S('Markdown to append') }, ['page_id'])),
  tool('notion_get_page', 'Retrieve a Notion page and its child blocks as markdown.', schema({ page_id: S('Page id') }, ['page_id'])),
  // stripe
  tool('stripe_create_charge', 'Create a charge for a customer using a payment method or token.', schema({ customer: S('Customer id'), amount: N('Amount in cents'), currency: S('ISO currency'), description: S('Charge description') }, ['customer', 'amount', 'currency'])),
  tool('stripe_list_customers', 'List customers with email, created date, and subscription status.', schema({ email: S('Filter by email'), limit: N('Maximum customers') })),
  tool('stripe_refund_charge', 'Refund a charge in full or in part.', schema({ charge: S('Charge id'), amount: N('Amount in cents, optional') }, ['charge'])),
  tool('stripe_get_invoice', 'Fetch an invoice with line items and payment status.', schema({ invoice: S('Invoice id') }, ['invoice'])),
  // kubernetes
  tool('k8s_list_pods', 'List pods in a namespace with status, restarts, and node placement.', schema({ namespace: S('Namespace, default all'), label_selector: S('Label selector') })),
  tool('k8s_restart_deployment', 'Restart a deployment by rolling its pod template annotation.', schema({ namespace: S('Namespace'), deployment: S('Deployment name') }, ['deployment'])),
  tool('k8s_get_logs', 'Fetch container logs from a pod or deployment, optionally following or limiting lines.', schema({ pod: S('Pod name'), container: S('Container name'), tail: N('Number of lines') }, ['pod'])),
  tool('k8s_scale_deployment', 'Scale a deployment to a target replica count.', schema({ deployment: S('Deployment name'), replicas: N('Desired replicas') }, ['deployment', 'replicas'])),
  // datadog
  tool('datadog_list_monitors', 'List Datadog monitors filtered by tag, state, and name.', schema({ query: S('Monitor search query'), tags: A('Tag filters') })),
  tool('datadog_query_metrics', 'Query Datadog metrics and return aggregated time series.', schema({ query: S('Metric query'), from: N('Start epoch seconds'), to: N('End epoch seconds') }, ['query'])),
  tool('datadog_create_monitor', 'Create a Datadog monitor with a query, thresholds, and notification message.', schema({ name: S('Monitor name'), type: S('metric alert, log alert, or service check'), query: S('Monitor query') }, ['name', 'query'])),
  tool('datadog_list_events', 'List Datadog events in a time range, including deployments and alerts.', schema({ start: N('Start epoch'), end: N('End epoch') })),
  // linear
  tool('linear_create_issue', 'Create a Linear issue with title, description, team, and priority.', schema({ team: S('Team key'), title: S('Issue title'), description: S('Issue body'), priority: N('0-4 priority') }, ['team', 'title'])),
  tool('linear_search_issues', 'Search Linear issues by text, state, assignee, or cycle.', schema({ query: S('Search text'), state: S('Issue state') })),
  tool('linear_update_issue', 'Update a Linear issue state, assignee, or estimate.', schema({ id: S('Issue id'), state: S('New state') }, ['id'])),
  tool('linear_list_teams', 'List Linear teams and their members.', schema({})),
  // pagerduty
  tool('pd_list_incidents', 'List PagerDuty incidents filtered by status, urgency, and service.', schema({ status: S('triggered, acknowledged, or resolved'), service: S('Service id') })),
  tool('pd_acknowledge_incident', 'Acknowledge a PagerDuty incident to stop escalation.', schema({ incident: S('Incident id') }, ['incident'])),
  tool('pd_resolve_incident', 'Resolve a PagerDuty incident.', schema({ incident: S('Incident id') }, ['incident'])),
  tool('pd_get_oncall', 'Get the current on-call user for a schedule or escalation policy.', schema({ schedule: S('Schedule id') }, ['schedule'])),
];

const CORE = ['fs_read_file', 'fs_write_file', 'fs_search_files', 'fs_list_directory'];

const QUERIES = [
  ['search code for the compression helper', 'github_search_code'],
  ['open a pull request for the fix branch', 'github_create_pull_request'],
  ['create a new branch for the release', 'github_create_branch'],
  ['what issues are still open on the repo', 'github_list_issues'],
  ['send a message to the incident channel', 'slack_send_message'],
  ['search slack messages for the outage discussion', 'slack_search_messages'],
  ['list the slack channels we can post to', 'slack_list_channels'],
  ['react to the alert message with an emoji', 'slack_add_reaction'],
  ['run a postgres query for the failing rows', 'postgres_query'],
  ['describe the users table columns', 'postgres_describe_table'],
  ['explain analyze this slow SQL query', 'postgres_explain_query'],
  ['list postgres tables in the schema', 'postgres_list_tables'],
  ['list sentry errors in production', 'sentry_list_issues'],
  ['fetch the sentry issue stack trace', 'sentry_get_issue'],
  ['mark the sentry issue resolved', 'sentry_resolve_issue'],
  ['show recent sentry events for this release', 'sentry_list_events'],
  ['query grafana prometheus metrics for cpu', 'grafana_query_metrics'],
  ['list grafana dashboards in the folder', 'grafana_list_dashboards'],
  ['create an alert rule on the dashboard', 'grafana_create_alert'],
  ['get the grafana dashboard definition', 'grafana_get_dashboard'],
  ['search splunk logs for the error', 'splunk_search_logs'],
  ['list splunk indexes', 'splunk_list_indexes'],
  ['run the saved splunk search', 'splunk_run_saved_search'],
  ['read the config file from the workspace', 'fs_read_file'],
  ['write the generated file', 'fs_write_file'],
  ['search files matching the glob', 'fs_search_files'],
  ['take a screenshot of the page', 'browser_screenshot'],
  ['click the login button in the browser', 'browser_click'],
  ['type the email into the input', 'browser_type'],
  ['navigate the browser to the dashboard url', 'browser_navigate'],
  ['create a jira ticket for the bug', 'jira_create_ticket'],
  ['search jira issues with jql', 'jira_search_tickets'],
  ['transition the jira ticket to done', 'jira_transition_ticket'],
  ['add a comment to the jira issue', 'jira_add_comment'],
  ['search notion pages for the design doc', 'notion_search_pages'],
  ['create a notion page with the notes', 'notion_create_page'],
  ['update the notion page properties', 'notion_update_page'],
  ['get the notion page content as markdown', 'notion_get_page'],
  ['charge the customer for the subscription', 'stripe_create_charge'],
  ['list stripe customers by email', 'stripe_list_customers'],
  ['refund the stripe charge', 'stripe_refund_charge'],
  ['fetch the stripe invoice', 'stripe_get_invoice'],
  ['list kubernetes pods in the namespace', 'k8s_list_pods'],
  ['restart the kubernetes deployment', 'k8s_restart_deployment'],
  ['get the pod container logs', 'k8s_get_logs'],
  ['scale the deployment to three replicas', 'k8s_scale_deployment'],
  ['list datadog monitors by tag', 'datadog_list_monitors'],
  ['query datadog metrics for latency', 'datadog_query_metrics'],
  ['create a datadog monitor for errors', 'datadog_create_monitor'],
  ['list datadog events for the deployment', 'datadog_list_events'],
  ['create a linear issue for the regression', 'linear_create_issue'],
  ['search linear issues by assignee', 'linear_search_issues'],
  ['update the linear issue state', 'linear_update_issue'],
  ['list the linear teams', 'linear_list_teams'],
  ['list pagerduty incidents that are triggered', 'pd_list_incidents'],
  ['acknowledge the pagerduty incident', 'pd_acknowledge_incident'],
  ['resolve the pagerduty incident', 'pd_resolve_incident'],
  ['who is on call for the schedule', 'pd_get_oncall'],
];

describe('progressive tool disclosure', () => {
  it('renders a small subset and keeps schema tokens down', () => {
    const fullTokens = CATALOG.reduce((sum, t) => sum + estimateTokens(t), 0);
    const { tools, stats } = selectTools(CATALOG, 'restart the kubernetes deployment', {
      alwaysInclude: CORE,
      topK: 5,
    });

    console.log(`[tool-search] catalog: ${CATALOG.length} tools, ${fullTokens} schema tokens`);
    console.log(`[tool-search] selected: ${stats.selectedCount} tools + search, ${stats.selectedTokens} tokens (${stats.savingsPercent}% saved)`);
    console.log(`[tool-search] loaded: ${stats.retrievedNames.join(', ')}`);

    assert.strictEqual(CATALOG.length, 60);
    assert.ok(stats.savingsPercent >= 80, `expected >=80% savings, got ${stats.savingsPercent}%`);
    assert.ok(stats.selectedTokens < fullTokens / 5, 'selected subset should be <20% of catalog');
    assert.ok(stats.retrievedNames.includes('k8s_restart_deployment'));
    for (const name of CORE) {
      assert.ok(stats.selectedNames.includes(name), `core tool ${name} missing`);
    }
    assert.ok(tools.some((t) => t.name === 'tool_search'), 'search tool must be present');
  });

  it('retrieves the right tool for realistic requests (recall@5)', () => {
    let hits = 0;
    const misses = [];
    let totalSelected = 0;
    let totalFull = 0;

    for (const [query, expected] of QUERIES) {
      const { stats } = selectTools(CATALOG, query, { alwaysInclude: CORE, topK: 5 });
      totalSelected += stats.selectedTokens;
      totalFull += stats.fullTokens;
      if (stats.selectedNames.includes(expected)) hits++;
      else misses.push(`${expected} <- "${query}" (got: ${stats.retrievedNames.join(', ')})`);
    }

    const recall = hits / QUERIES.length;
    const avgSavings = Math.round((1 - totalSelected / totalFull) * 1000) / 10;
    console.log(`[tool-search] recall@5: ${hits}/${QUERIES.length} (${Math.round(recall * 100)}%), mean schema savings ${avgSavings}%`);
    if (misses.length) console.log('[tool-search] misses:\n  ' + misses.join('\n  '));

    assert.ok(recall >= 0.85, `expected recall@5 >= 0.85, got ${recall}`);
    assert.ok(avgSavings >= 80, `expected mean savings >= 80%, got ${avgSavings}%`);
  });

  it('is deterministic and handles an empty query', () => {
    const a = selectTools(CATALOG, 'list kubernetes pods', { alwaysInclude: CORE });
    const b = selectTools(CATALOG, 'list kubernetes pods', { alwaysInclude: CORE });
    assert.deepStrictEqual(a.stats.selectedNames, b.stats.selectedNames);

    const empty = selectTools(CATALOG, '', { alwaysInclude: CORE, topK: 5 });
    assert.deepStrictEqual([...empty.stats.selectedNames].sort(), [...CORE].sort());
    assert.ok(empty.stats.savingsPercent >= 90, 'core-only payload should be tiny');
  });
});
