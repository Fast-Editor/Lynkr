/**
 * `lynkr tray` — menu-bar status icon (xbar / SwiftBar / Argos plugin).
 *
 * Contract:
 *   - the title names the model that served the last request, coloured by
 *     its routing tier; a stopped proxy renders a grey offline item, never a
 *     plugin error (always exit 0)
 *   - output only uses line attributes every supported app accepts: xbar
 *     rejects the whole menu on an unknown key
 *   - dynamic text can't break the line format (`|`, line breaks)
 *   - the port comes from LYNKR_PORT, else the .env next to the plugin
 *   - --install writes an executable wrapper with absolute paths into the
 *     detected plugin folder and only ever replaces or removes its own files
 *   - /dashboard/api/statusline carries the TIER_* map the menu displays
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

process.env.DATABRICKS_API_KEY = process.env.DATABRICKS_API_KEY || 'test-key';
process.env.DATABRICKS_API_BASE = process.env.DATABRICKS_API_BASE || 'http://test.com';
process.env.LOG_FILE_ENABLED = 'false';

const {
  renderMenu,
  resolvePort,
  detectPluginDir,
  buildPluginScript,
  resolveNodePath,
  install,
  uninstall,
  parseArgs,
  TIER_COLORS,
} = require('../bin/lynkr-tray');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const NOW = 1_800_000_000_000;

const STATUS = {
  last: { tier: 'MEDIUM', provider: 'ollama', model: 'minimax-m3:cloud', pinned: false, at: NOW - 5 * 60000 },
  todaySpendUsd: 0.0612,
  cacheReadPct: 67,
  tiers: {
    SIMPLE: 'ollama:qwen3:8b',
    MEDIUM: 'ollama:minimax-m3:cloud',
    COMPLEX: 'openrouter:anthropic/claude-sonnet-4.5',
    REASONING: 'databricks:databricks-claude-opus-4-6',
  },
};

// Every key xbar's parser accepts (pkg/plugins/item_params.go); anything
// else makes xbar reject the plugin's entire output.
const XBAR_KEYS = new Set([
  'disabled', 'key', 'href', 'color', 'font', 'size', 'shell', 'bash', 'templateImage', 'image',
  'terminal', 'refresh', 'dropdown', 'length', 'trim', 'alternate', 'emojize', 'ansi',
]);

// Minimal port of xbar's attribute parser: quoted or bare values.
function parseAttrs(line) {
  const pipe = line.indexOf('|');
  if (pipe < 0) return { text: line, attrs: {} };
  const attrs = {};
  const re = /(\w+)=(?:"([^"]*)"|'([^']*)'|(\S+))/g;
  let m;
  while ((m = re.exec(line.slice(pipe + 1)))) attrs[m[1]] = m[2] ?? m[3] ?? m[4];
  return { text: line.slice(0, pipe).trim(), attrs };
}

function render(result, opts = {}) {
  return renderMenu(result, { port: 8081, platform: 'darwin', now: NOW, ...opts });
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lynkr-tray-${prefix}-`));
}

// --- rendering ---------------------------------------------------------------

test('title shows the served model in its tier colour; dropdown shows decision, spend and tiers', () => {
  const lines = render({ online: true, status: STATUS }, { envPath: '/srv/lynkr/.env' });
  const title = parseAttrs(lines[0]);
  assert.equal(title.text, '◆ minimax-m3:cloud');
  assert.equal(title.attrs.color, TIER_COLORS.MEDIUM);
  assert.equal(title.attrs.length, '30');
  assert.equal(lines[1], '---');

  assert.equal(parseAttrs(lines[2]).text, 'MEDIUM → minimax-m3:cloud (ollama)');
  assert.ok(lines.includes('Last request 5 min ago'));
  assert.ok(lines.includes('Today $0.06 · cache 67%'));

  const header = lines.indexOf('Routing tiers');
  assert.ok(header > 0);
  const tiers = lines.slice(header + 1, header + 5).map(parseAttrs);
  assert.deepEqual(tiers.map((t) => t.text), [
    '--SIMPLE → ollama:qwen3:8b',
    '--MEDIUM → ollama:minimax-m3:cloud',
    '--COMPLEX → openrouter:anthropic/claude-sonnet-4.5',
    '--REASONING → databricks:databricks-claude-opus-4-6',
  ]);
  assert.deepEqual(tiers.map((t) => t.attrs.color), Object.values(TIER_COLORS));
  // A top-level separator closes the submenu (xbar/Argos nesting rules).
  assert.equal(lines[header + 5], '---');

  const dashboard = parseAttrs(lines.find((l) => l.startsWith('Open dashboard')));
  assert.equal(dashboard.attrs.href, 'http://127.0.0.1:8081/dashboard');
  const edit = parseAttrs(lines.find((l) => l.startsWith('Edit settings')));
  assert.deepEqual(edit.attrs, { bash: '/usr/bin/open', param1: '-t', param2: '/srv/lynkr/.env', terminal: 'false' });
  assert.equal(parseAttrs(lines.at(-1)).attrs.refresh, 'true');
});

test('pinned requests are marked, and lines with config text opt out of emoji shortcodes', () => {
  const status = { ...STATUS, last: { ...STATUS.last, pinned: true } };
  const lines = render({ online: true, status });
  assert.equal(parseAttrs(lines[2]).text, 'MEDIUM → minimax-m3:cloud (ollama) · pinned');
  for (const l of [lines[0], lines[2], ...lines.filter((x) => x.startsWith('--') && x !== '---')]) {
    assert.equal(parseAttrs(l).attrs.emojize, 'false', l);
  }
});

test('last-request age is humanised', () => {
  const at = (ms) => render({ online: true, status: { ...STATUS, last: { ...STATUS.last, at: NOW - ms } } });
  assert.ok(at(20 * 1000).includes('Last request just now'));
  assert.ok(at(3 * 3600 * 1000).includes('Last request 3 h ago'));
  assert.ok(at(2 * 86400 * 1000).includes('Last request 2 d ago'));
  // Missing timestamp: no age line rather than "NaN min ago".
  const noAt = render({ online: true, status: { ...STATUS, last: { ...STATUS.last, at: undefined } } });
  assert.ok(!noAt.some((l) => l.startsWith('Last request')));
});

test('an unknown tier gets no colour; a row without a model keeps a readable title', () => {
  const lines = render({ online: true, status: { ...STATUS, last: { ...STATUS.last, tier: null } } });
  assert.equal(parseAttrs(lines[0]).attrs.color, undefined);
  assert.equal(parseAttrs(lines[2]).text, '? → minimax-m3:cloud (ollama)');

  const noModel = render({ online: true, status: { ...STATUS, last: { ...STATUS.last, model: null } } });
  assert.equal(parseAttrs(noModel[0]).text, '◆ Lynkr');
  assert.equal(parseAttrs(noModel[0]).attrs.color, TIER_COLORS.MEDIUM);
  assert.equal(parseAttrs(noModel[2]).text, 'MEDIUM → ? (ollama)');
});

test('offline: grey item, the port it tried, no dashboard link, settings still editable', () => {
  const lines = render({ online: false }, { port: 9000, envPath: '/srv/lynkr/.env' });
  assert.deepEqual(parseAttrs(lines[0]), { text: '◇ Lynkr', attrs: { color: '#94a3b8' } });
  assert.ok(lines.includes('Lynkr is not running on port 9000'));
  assert.ok(!lines.some((l) => l.startsWith('Open dashboard')));
  assert.ok(lines.some((l) => l.startsWith('Edit settings')));
  assert.ok(!lines.includes('Routing tiers'));
});

test('running with no traffic, or with a failing status API', () => {
  const idle = render({ online: true, status: { ...STATUS, last: null, todaySpendUsd: null, cacheReadPct: null } });
  assert.equal(idle[0], '◆ Lynkr');
  assert.ok(idle.includes('No traffic yet'));
  assert.ok(!idle.some((l) => l.startsWith('Today')));
  assert.ok(idle.includes('Routing tiers'));

  const failing = render({ online: true, error: 'HTTP 500' });
  assert.equal(failing[0], '◆ Lynkr');
  assert.ok(failing.includes('Status unavailable (HTTP 500)'));
  assert.ok(failing.some((l) => l.startsWith('Open dashboard')));
});

test('tier routing off vs. an older server that sends no tier map', () => {
  const off = render({ online: true, status: { ...STATUS, tiers: null } });
  assert.ok(off.includes('Tier routing off (set all four TIER_* in .env)'));
  assert.ok(!off.includes('Routing tiers'));

  const { tiers: _omit, ...legacy } = STATUS;
  const old = render({ online: true, status: legacy });
  assert.ok(!old.includes('Routing tiers'));
  assert.ok(!old.some((l) => l.startsWith('Tier routing off')));
});

test('settings shortcut uses xdg-open on Linux and is omitted where no opener is known or no .env exists', () => {
  const linux = render({ online: true, status: STATUS }, { platform: 'linux', envPath: '/home/me/lynkr/.env' });
  const edit = parseAttrs(linux.find((l) => l.startsWith('Edit settings')));
  assert.deepEqual(edit.attrs, { bash: 'xdg-open', param1: '/home/me/lynkr/.env', terminal: 'false' });

  const win = render({ online: true, status: STATUS }, { platform: 'win32', envPath: 'C:\\lynkr\\.env' });
  assert.ok(!win.some((l) => l.startsWith('Edit settings')));
  assert.ok(!render({ online: true, status: STATUS }).some((l) => l.startsWith('Edit settings')));
});

test('dynamic text cannot inject attributes or extra lines; paths with spaces are quoted', () => {
  const status = {
    ...STATUS,
    last: { ...STATUS.last, model: 'evil | href=http://x', provider: 'multi\nline' },
    tiers: { ...STATUS.tiers, SIMPLE: 'ollama:a|b' },
  };
  const lines = render({ online: true, status }, { envPath: '/Users/me/My Lynkr/.env' });
  for (const l of lines) assert.ok(!l.includes('\n'));
  assert.equal(parseAttrs(lines[0]).text, '◆ evil   href=http://x');
  assert.equal(parseAttrs(lines[0]).attrs.href, undefined);
  assert.equal(parseAttrs(lines[2]).text, 'MEDIUM → evil   href=http://x (multi line)');
  assert.ok(lines.some((l) => parseAttrs(l).text === '--SIMPLE → ollama:a b'));
  const edit = lines.find((l) => l.startsWith('Edit settings'));
  assert.ok(edit.includes('param2="/Users/me/My Lynkr/.env"'), edit);
  assert.equal(parseAttrs(edit).attrs.param2, '/Users/me/My Lynkr/.env');
});

test('every rendered line uses only attribute keys xbar accepts', () => {
  const cases = [
    render({ online: true, status: STATUS }, { envPath: '/a/.env' }),
    render({ online: true, status: STATUS }, { envPath: '/a/.env', platform: 'linux' }),
    render({ online: true, status: { ...STATUS, tiers: null, last: null } }),
    render({ online: true, error: 'HTTP 503' }),
    render({ online: false }, { envPath: '/a/.env' }),
  ];
  for (const lines of cases) {
    for (const l of lines) {
      for (const key of Object.keys(parseAttrs(l).attrs)) {
        assert.ok(XBAR_KEYS.has(key) || /^param\d+$/.test(key), `unsupported key '${key}' in: ${l}`);
      }
    }
  }
});

// --- port & paths ------------------------------------------------------------

test('port: LYNKR_PORT, then the .env PORT, then PORT, then 8081; invalid values skipped', () => {
  assert.equal(resolvePort({ LYNKR_PORT: '9100', PORT: '9200' }, { PORT: '9300' }), 9100);
  assert.equal(resolvePort({ PORT: '9200' }, { PORT: '9300' }), 9300);
  assert.equal(resolvePort({ PORT: '9200' }, {}), 9200);
  assert.equal(resolvePort({}, {}), 8081);
  assert.equal(resolvePort({ LYNKR_PORT: 'abc', PORT: '' }, { PORT: '70000' }), 8081);
  assert.equal(resolvePort({ LYNKR_PORT: '0' }, { PORT: '8082' }), 8082);
});

test('resolveNodePath prefers the PATH entry that resolves to the running node', () => {
  const dir = tmpDir('node');
  try {
    const real = path.join(dir, 'Cellar', 'node', '99.0.0', 'bin', 'node');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, '');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(real, path.join(bin, 'node'));
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'node'), '');

    const search = ['relative/bin', other, bin].join(path.delimiter);
    assert.equal(resolveNodePath(real, search), path.join(bin, 'node'));
    assert.equal(resolveNodePath(real, other), real);
    assert.equal(resolveNodePath(path.join(dir, 'missing'), search), path.join(dir, 'missing'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin folder detection: SwiftBar, then xbar on macOS; Argos on Linux; null otherwise', () => {
  const home = '/Users/me';
  const xbar = path.join(home, 'Library', 'Application Support', 'xbar', 'plugins');
  const argos = path.join(home, '.config', 'argos');
  const has = (...dirs) => (p) => dirs.includes(p);

  assert.deepEqual(
    detectPluginDir({ platform: 'darwin', home, exists: has('/sb', xbar), swiftBarDir: () => '/sb' }),
    { app: 'SwiftBar', dir: '/sb' }
  );
  // SwiftBar configured but its folder is gone → fall through to xbar.
  assert.deepEqual(
    detectPluginDir({ platform: 'darwin', home, exists: has(xbar), swiftBarDir: () => '/sb' }),
    { app: 'xbar', dir: xbar }
  );
  assert.equal(detectPluginDir({ platform: 'darwin', home, exists: has(), swiftBarDir: () => null }), null);
  assert.deepEqual(
    detectPluginDir({ platform: 'linux', home, exists: has(argos), swiftBarDir: () => '/sb' }),
    { app: 'Argos', dir: argos }
  );
  assert.equal(detectPluginDir({ platform: 'win32', home, exists: () => true, swiftBarDir: () => '/sb' }), null);
});

// --- install / uninstall -----------------------------------------------------

test('plugin script runs Lynkr from the install directory with quoted absolute paths', () => {
  const script = buildPluginScript({
    nodePath: '/opt/homebrew/bin/node',
    cliPath: "/Users/o'neil/lynkr/bin/cli.js",
    workDir: '/Users/me/My Lynkr',
    version: '1.2.3',
  });
  assert.ok(script.startsWith('#!/bin/sh\n'));
  assert.ok(script.includes('# <xbar.title>Lynkr</xbar.title>'));
  assert.ok(script.includes('# <xbar.version>v1.2.3</xbar.version>'));
  assert.ok(script.includes("cd '/Users/me/My Lynkr' 2>/dev/null\n"));
  assert.ok(script.includes(`exec '/opt/homebrew/bin/node' '/Users/o'\\''neil/lynkr/bin/cli.js' tray\n`));
});

test('install writes an executable plugin and replaces only its own earlier files', () => {
  const dir = tmpDir('plugins');
  try {
    const opts = { dir, workDir: '/srv/lynkr', nodePath: '/usr/bin/node', cliPath: '/srv/lynkr/bin/cli.js', version: '1.0.0' };
    fs.writeFileSync(path.join(dir, 'lynkr.other.sh'), '#!/bin/sh\necho mine\n');
    fs.writeFileSync(path.join(dir, 'weather.5m.sh'), '#!/bin/sh\n');

    const first = install({ ...opts, interval: '30s' });
    assert.equal(first.file, path.join(dir, 'lynkr.30s.sh'));
    assert.equal(first.app, null);
    assert.equal(first.envPath, path.join('/srv/lynkr', '.env'));
    assert.deepEqual(first.replaced, []);
    assert.equal(fs.statSync(first.file).mode & 0o777, 0o755);

    const second = install(opts);
    assert.equal(second.file, path.join(dir, 'lynkr.10s.sh'));
    assert.deepEqual(second.replaced, [first.file]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['lynkr.10s.sh', 'lynkr.other.sh', 'weather.5m.sh']);

    // Re-installing the same interval rewrites in place.
    assert.deepEqual(install(opts).replaced, []);

    assert.deepEqual(uninstall({ dir }), { dir, removed: [second.file] });
    assert.deepEqual(fs.readdirSync(dir).sort(), ['lynkr.other.sh', 'weather.5m.sh']);
    assert.deepEqual(uninstall({ dir }).removed, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install refuses bad intervals, missing folders, and foreign files with its name', () => {
  const dir = tmpDir('refuse');
  try {
    assert.throws(() => install({ dir, interval: '5x' }), /Invalid --interval '5x'/);
    assert.throws(() => install({ dir, interval: '0s' }), /Invalid --interval/);
    assert.throws(() => install({ dir: path.join(dir, 'missing') }), /Plugin folder not found/);
    assert.throws(() => install({ detect: () => null }), /No menu-bar plugin folder found/);
    assert.throws(() => uninstall({ detect: () => null }), /--dir <dir>/);

    const foreign = path.join(dir, 'lynkr.10s.sh');
    fs.writeFileSync(foreign, '#!/bin/sh\necho somebody else\n');
    assert.throws(() => install({ dir }), /Refusing to overwrite/);
    assert.equal(fs.readFileSync(foreign, 'utf8'), '#!/bin/sh\necho somebody else\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install uses the detected app folder when --dir is not given', () => {
  const dir = tmpDir('detected');
  try {
    const result = install({ detect: () => ({ app: 'SwiftBar', dir }), workDir: '/srv/lynkr' });
    assert.equal(result.app, 'SwiftBar');
    assert.equal(result.file, path.join(dir, 'lynkr.10s.sh'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('argument parsing', () => {
  assert.deepEqual(parseArgs([]), { mode: 'render' });
  assert.deepEqual(parseArgs(['--install', '--dir', '/p', '--interval', '1m']), { mode: 'install', dir: '/p', interval: '1m' });
  assert.deepEqual(parseArgs(['--interval=30s', '--install', '--dir=/My Plugins']), { mode: 'install', dir: '/My Plugins', interval: '30s' });
  assert.deepEqual(parseArgs(['--uninstall']), { mode: 'uninstall' });
  assert.deepEqual(parseArgs(['-h']), { mode: 'help' });
  assert.throws(() => parseArgs(['--bogus']), /Unknown or incomplete option: --bogus/);
  assert.throws(() => parseArgs(['--install', '--dir']), /incomplete option: --dir/);
  assert.throws(() => parseArgs(['--install', '--dir=']), /incomplete option: --dir=/);
});

// --- end to end --------------------------------------------------------------

function run(file, args, { cwd, env = {} } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env: { PATH: process.env.PATH, HOME: os.homedir(), ...env }, timeout: 15000 },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('end to end: `lynkr tray` reads PORT from .env and renders the live status', async () => {
  const server = http.createServer((req, res) => {
    if (req.url !== '/dashboard/api/statusline') {
      res.statusCode = 404;
      return res.end();
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ...STATUS, last: { ...STATUS.last, at: Date.now() } }));
  });
  const port = await listen(server);
  const work = tmpDir('work');
  const plugins = tmpDir('e2e-plugins');
  try {
    fs.writeFileSync(path.join(work, '.env'), `PORT=${port}\nTIER_SIMPLE=ollama:qwen3:8b\n`);

    const direct = await run(process.execPath, [CLI, 'tray'], { cwd: work });
    assert.equal(direct.code, 0, direct.stderr);
    const lines = direct.stdout.trimEnd().split('\n');
    assert.equal(parseAttrs(lines[0]).text, '◆ minimax-m3:cloud');
    assert.ok(lines.includes('Last request just now'));
    assert.ok(lines.some((l) => parseAttrs(l).attrs.href === `http://127.0.0.1:${port}/dashboard`));
    assert.ok(lines.some((l) => l.startsWith('Edit settings')));

    // The installed wrapper runs the same thing from any working directory,
    // with the minimal environment a menu-bar app provides.
    const installed = await run(process.execPath, [CLI, 'tray', '--install', '--dir', plugins], { cwd: work });
    assert.equal(installed.code, 0, installed.stderr);
    assert.match(installed.stdout, /Installed the Lynkr menu-bar plugin: .*lynkr\.10s\.sh/);
    assert.match(installed.stdout, /It reads PORT and opens settings from .*\.env\./);
    const plugin = path.join(plugins, 'lynkr.10s.sh');
    const viaPlugin = await run('/bin/sh', [plugin], { cwd: os.tmpdir(), env: { PATH: '/usr/bin:/bin' } });
    assert.equal(viaPlugin.code, 0, viaPlugin.stderr);
    assert.equal(viaPlugin.stdout, direct.stdout);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(plugins, { recursive: true, force: true });
  }
});

test('end to end: a stopped proxy renders the offline menu and exits 0', async () => {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve)); // nothing listens here now
  const work = tmpDir('offline');
  try {
    const out = await run(process.execPath, [CLI, 'tray'], { cwd: work, env: { LYNKR_PORT: String(port) } });
    assert.equal(out.code, 0, out.stderr);
    assert.ok(out.stdout.startsWith('◇ Lynkr | color=#94a3b8\n'));
    assert.ok(out.stdout.includes(`Lynkr is not running on port ${port}\n`));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('end to end: installing from a directory without .env says which port the plugin will use', async () => {
  const work = tmpDir('no-env');
  const plugins = tmpDir('no-env-plugins');
  try {
    const out = await run(process.execPath, [CLI, 'tray', '--install', '--dir', plugins, '--interval', '1m'], { cwd: work });
    assert.equal(out.code, 0, out.stderr);
    assert.ok(fs.existsSync(path.join(plugins, 'lynkr.1m.sh')));
    assert.match(out.stdout, /there is no \.env in .*\n.*port 8081 unless LYNKR_PORT or PORT is set/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(plugins, { recursive: true, force: true });
  }
});

test('end to end: usage errors exit 2 with the usage text', async () => {
  const out = await run(process.execPath, [CLI, 'tray', '--bogus']);
  assert.equal(out.code, 2);
  assert.match(out.stderr, /Unknown or incomplete option: --bogus/);
  assert.match(out.stderr, /lynkr tray --install/);
});

// --- status API --------------------------------------------------------------

test('statusline API carries the tier map, or null when tier routing is off', () => {
  const telemetry = require('../src/routing/telemetry');
  telemetry._disableForTests();
  const config = require('../src/config');
  const api = require('../src/dashboard/api');
  const saved = { ...config.modelTiers };
  const call = () => {
    let status = 200;
    let body;
    api.statusline({}, { status(s) { status = s; return this; }, json(b) { body = b; } });
    return { status, body };
  };
  try {
    Object.assign(config.modelTiers, { enabled: true, ...STATUS.tiers });
    const on = call();
    assert.equal(on.status, 200);
    assert.deepEqual(on.body.tiers, STATUS.tiers);
    assert.ok('last' in on.body && 'todaySpendUsd' in on.body && 'cacheReadPct' in on.body);

    Object.assign(config.modelTiers, { enabled: false, REASONING: null });
    assert.equal(call().body.tiers, null);
  } finally {
    Object.keys(config.modelTiers).forEach((k) => delete config.modelTiers[k]);
    Object.assign(config.modelTiers, saved);
    telemetry._resetForTests();
  }
});
