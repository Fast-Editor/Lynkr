#!/usr/bin/env node
/**
 * lynkr tray — menu-bar status icon for the local Lynkr proxy.
 *
 * Prints a menu in the BitBar plugin format, which xbar and SwiftBar
 * (macOS) and Argos (GNOME) render as a menu-bar item. The title shows the
 * model that served the last routed request, coloured by its routing tier
 * (same palette as the dashboard). The dropdown shows the tier decision,
 * today's spend and cache share, the TIER_* routing map, and shortcuts to
 * the dashboard and to the .env file (tier rules and provider keys
 * hot-reload when it is saved).
 *
 * Like lynkr-statusline, rendering makes ONE local HTTP call with a short
 * timeout and always exits 0: a stopped proxy shows a grey "offline" item
 * instead of a plugin error, since the menu-bar app re-runs this every few
 * seconds.
 *
 * Usage:
 *   lynkr tray                                     print the menu (what the plugin runs)
 *   lynkr tray --install [--dir <dir>] [--interval 10s]
 *   lynkr tray --uninstall [--dir <dir>]
 *
 * Run --install from the directory that holds Lynkr's .env: the plugin runs
 * there, so it reads PORT from the same file the server does.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DEFAULT_PORT = 8081;
const TIMEOUT_MS = 1000;
const DEFAULT_INTERVAL = '10s';
const TITLE_LENGTH = 30;
// Identifies plugin files written by --install, so a re-install or
// --uninstall only ever removes our own files from the plugin folder.
const PLUGIN_MARKER = '<xbar.title>Lynkr</xbar.title>';
const PLUGIN_FILE_RE = /^lynkr\..+\.sh$/;

// Tier colours match the dashboard's tier badges (Tailwind 500 shades).
const TIER_COLORS = {
  SIMPLE: '#22c55e',
  MEDIUM: '#3b82f6',
  COMPLEX: '#f59e0b',
  REASONING: '#a855f7',
};
const OFFLINE_COLOR = '#94a3b8';

const USAGE = `Usage:
  lynkr tray                                     Print the menu (run by the menu-bar app)
  lynkr tray --install [--dir <dir>] [--interval <time>]
                                                 Install the menu-bar plugin
  lynkr tray --uninstall [--dir <dir>]           Remove the menu-bar plugin

Options:
  --dir <dir>        Plugin folder (default: detect SwiftBar or xbar on macOS,
                     Argos on Linux)
  --interval <time>  Refresh interval: a number plus s, m, h or d (default: ${DEFAULT_INTERVAL})

Run --install from the directory that holds Lynkr's .env.`;

// ── Rendering ───────────────────────────────────────────────────────────

// Menu text must not contain the attribute separator or line breaks.
function clean(value) {
  return String(value ?? '').replace(/[|\r\n]+/g, ' ').trim();
}

// Attribute values are space-separated; xbar, SwiftBar and Argos all accept
// a quoted value, but none of them support escapes inside it.
function quoteAttr(value) {
  const s = String(value);
  if (!/[\s"']/.test(s)) return s;
  return s.includes('"') ? `'${s}'` : `"${s}"`;
}

// One menu line. Only keys every supported app understands may be used —
// xbar rejects the whole plugin output on an unknown key.
function line(text, params = {}) {
  const attrs = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${quoteAttr(value)}`);
  return attrs.length ? `${text} | ${attrs.join(' ')}` : text;
}

function formatAge(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

// The click action that opens `file` in a text editor, as line() params.
function openFileAction(file, platform) {
  if (platform === 'darwin') return { bash: '/usr/bin/open', param1: '-t', param2: file, terminal: 'false' };
  if (platform === 'linux') return { bash: 'xdg-open', param1: file, terminal: 'false' };
  return null;
}

/**
 * Build the plugin output from a fetchStatus() result.
 *
 * @param {{online: boolean, status?: object, error?: string}} result
 * @param {{port: number, envPath?: string|null, platform?: string, now?: number}} opts
 * @returns {string[]} output lines
 */
function renderMenu(result, { port, envPath = null, platform = process.platform, now = Date.now() }) {
  const { online, status, error } = result;
  const last = status?.last || null;
  const lines = [];

  // Model names come from the user's config, so emoji shortcodes in them
  // (`:cloud:`) must not be rendered as emoji.
  const text = (value, params = {}) => line(value, { ...params, emojize: 'false' });

  if (!online) {
    lines.push(line('◇ Lynkr', { color: OFFLINE_COLOR }), '---');
    lines.push(`Lynkr is not running on port ${port}`);
  } else if (last) {
    const color = TIER_COLORS[last.tier];
    const model = clean(last.model);
    lines.push(text(`◆ ${model || 'Lynkr'}`, { color, length: TITLE_LENGTH }), '---');
    const served = `${clean(last.tier) || '?'} → ${model || '?'} (${clean(last.provider) || '?'})`;
    lines.push(text(served + (last.pinned ? ' · pinned' : ''), { color }));
    if (Number.isFinite(last.at)) lines.push(`Last request ${formatAge(now - last.at)}`);
  } else {
    lines.push('◆ Lynkr', '---');
    lines.push(error ? `Status unavailable (${clean(error)})` : 'No traffic yet');
  }

  if (online && status) {
    const today = [];
    if (typeof status.todaySpendUsd === 'number') today.push(`$${status.todaySpendUsd.toFixed(2)}`);
    if (typeof status.cacheReadPct === 'number') today.push(`cache ${status.cacheReadPct}%`);
    if (today.length) lines.push(`Today ${today.join(' · ')}`);

    // `tiers` is absent on servers older than this command: show nothing.
    if (status.tiers === null) {
      lines.push('Tier routing off (set all four TIER_* in .env)');
    } else if (status.tiers && typeof status.tiers === 'object') {
      lines.push('Routing tiers');
      for (const [tier, target] of Object.entries(status.tiers)) {
        lines.push(text(`--${clean(tier)} → ${clean(target) || 'not set'}`, { color: TIER_COLORS[tier] }));
      }
    }
  }

  lines.push('---');
  if (online) lines.push(line('Open dashboard', { href: `http://127.0.0.1:${port}/dashboard` }));
  const edit = envPath && openFileAction(envPath, platform);
  if (edit) lines.push(line('Edit settings (.env)', edit));
  lines.push(line('Refresh', { refresh: 'true' }));
  return lines;
}

// ── Status ──────────────────────────────────────────────────────────────

function readEnvFile(envPath) {
  try {
    return require('dotenv').parse(fs.readFileSync(envPath));
  } catch {
    return {};
  }
}

// LYNKR_PORT (shared with lynkr-statusline) overrides; otherwise the PORT
// in the .env next to the plugin, then a PORT in the environment.
function resolvePort(env = process.env, fileEnv = {}) {
  for (const value of [env.LYNKR_PORT, fileEnv.PORT, env.PORT]) {
    const port = Number(value);
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  }
  return DEFAULT_PORT;
}

async function fetchStatus(port, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(`http://127.0.0.1:${port}/dashboard/api/statusline`, { signal: controller.signal });
    } catch {
      return { online: false };
    }
    if (!res.ok) return { online: true, error: `HTTP ${res.status}` };
    try {
      return { online: true, status: await res.json() };
    } catch {
      return { online: true, error: 'unexpected response' };
    }
  } finally {
    clearTimeout(timer);
  }
}

// ── Install ─────────────────────────────────────────────────────────────

function readSwiftBarPluginDir() {
  try {
    const dir = execFileSync('defaults', ['read', 'com.ameba.SwiftBar', 'PluginDirectory'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return dir ? dir.replace(/^~(?=$|\/)/, os.homedir()) : null;
  } catch {
    return null; // SwiftBar not installed, or no plugin folder chosen yet
  }
}

function detectPluginDir({
  platform = process.platform,
  home = os.homedir(),
  exists = fs.existsSync,
  swiftBarDir = readSwiftBarPluginDir,
} = {}) {
  if (platform === 'darwin') {
    const swiftbar = swiftBarDir();
    if (swiftbar && exists(swiftbar)) return { app: 'SwiftBar', dir: swiftbar };
    const xbar = path.join(home, 'Library', 'Application Support', 'xbar', 'plugins');
    if (exists(xbar)) return { app: 'xbar', dir: xbar };
  } else if (platform === 'linux') {
    const argos = path.join(home, '.config', 'argos');
    if (exists(argos)) return { app: 'Argos', dir: argos };
  }
  return null;
}

// The `node` on PATH when it is the binary running us, else execPath.
// Homebrew's /opt/homebrew/bin/node keeps working across upgrades;
// process.execPath (a versioned Cellar path) does not.
function resolveNodePath(execPath = process.execPath, searchPath = process.env.PATH || '') {
  let real;
  try {
    real = fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const dir of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'node');
    try {
      if (fs.realpathSync(candidate) === real) return candidate;
    } catch { /* no node here */ }
  }
  return execPath;
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// Absolute paths throughout: menu-bar apps run plugins with a minimal PATH
// that usually can't find a version-managed `node`.
function buildPluginScript({ nodePath, cliPath, workDir, version }) {
  return [
    '#!/bin/sh',
    `# ${PLUGIN_MARKER}`,
    `# <xbar.version>v${version}</xbar.version>`,
    "# <xbar.desc>Served model, routing tier and today's spend for the local Lynkr proxy.</xbar.desc>",
    '# <xbar.abouturl>https://github.com/Fast-Editor/Lynkr</xbar.abouturl>',
    '#',
    '# Written by `lynkr tray --install`. Re-run it after moving Lynkr or',
    '# switching Node versions; `lynkr tray --uninstall` removes this file.',
    `cd ${shQuote(workDir)} 2>/dev/null`,
    `exec ${shQuote(nodePath)} ${shQuote(cliPath)} tray`,
    '',
  ].join('\n');
}

function isOwnPlugin(file) {
  try {
    return fs.readFileSync(file, 'utf8').includes(PLUGIN_MARKER);
  } catch {
    return false;
  }
}

// Remove plugin files a previous --install wrote (any interval) except
// `keep`, so re-installing with a new interval doesn't leave two items.
function removeOwnPlugins(dir, keep = null) {
  const removed = [];
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (file !== keep && PLUGIN_FILE_RE.test(name) && isOwnPlugin(file)) {
      fs.unlinkSync(file);
      removed.push(file);
    }
  }
  return removed;
}

function resolveTargetDir(dirOption, detect) {
  if (dirOption) {
    const dir = path.resolve(dirOption);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error(`Plugin folder not found: ${dir}`);
    }
    return { app: null, dir };
  }
  const found = detect();
  if (!found) {
    throw new Error(
      'No menu-bar plugin folder found. Install SwiftBar or xbar (macOS) or Argos (GNOME),\n' +
      'or pass the plugin folder with --dir <dir>.'
    );
  }
  return found;
}

function install({
  dir: dirOption,
  interval = DEFAULT_INTERVAL,
  workDir = process.cwd(),
  nodePath = resolveNodePath(),
  cliPath = path.join(__dirname, 'cli.js'),
  version = require('../package.json').version,
  detect = detectPluginDir,
} = {}) {
  if (!/^[1-9]\d*[smhd]$/.test(interval)) {
    throw new Error(`Invalid --interval '${interval}': use a number plus s, m, h or d (e.g. 10s, 1m).`);
  }
  const { app, dir } = resolveTargetDir(dirOption, detect);
  const file = path.join(dir, `lynkr.${interval}.sh`);
  if (fs.existsSync(file) && !isOwnPlugin(file)) {
    throw new Error(`Refusing to overwrite ${file}: it wasn't written by lynkr tray --install.`);
  }
  fs.writeFileSync(file, buildPluginScript({ nodePath, cliPath, workDir, version }), { mode: 0o755 });
  fs.chmodSync(file, 0o755); // writeFileSync's mode is masked by umask
  // Only after the new plugin is in place, so a failed write keeps the old one.
  const replaced = removeOwnPlugins(dir, file);
  return { app, file, replaced, envPath: path.join(workDir, '.env') };
}

function uninstall({ dir: dirOption, detect = detectPluginDir } = {}) {
  const { dir } = resolveTargetDir(dirOption, detect);
  return { dir, removed: removeOwnPlugins(dir) };
}

// ── CLI ─────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = { mode: 'render' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const valued = arg.match(/^--(dir|interval)(?:=(.+))?$/);
    if (arg === '--install') opts.mode = 'install';
    else if (arg === '--uninstall') opts.mode = 'uninstall';
    else if (arg === '-h' || arg === '--help') opts.mode = 'help';
    else if (valued && valued[2] !== undefined) opts[valued[1]] = valued[2];
    else if (valued && argv[i + 1] !== undefined) opts[valued[1]] = argv[++i];
    else {
      throw new Error(`Unknown or incomplete option: ${arg}`);
    }
  }
  return opts;
}

async function render() {
  const envPath = path.join(process.cwd(), '.env');
  const hasEnv = fs.existsSync(envPath);
  const port = resolvePort(process.env, hasEnv ? readEnvFile(envPath) : {});
  const result = await fetchStatus(port);
  process.stdout.write(renderMenu(result, { port, envPath: hasEnv ? envPath : null }).join('\n') + '\n');
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`${err.message}\n\n${USAGE}`);
    process.exit(2);
  }

  if (opts.mode === 'help') {
    console.log(USAGE);
    return;
  }

  if (opts.mode === 'render') {
    try {
      await render();
    } catch (err) {
      // Never exit non-zero: the menu-bar app would replace the item with
      // its own error icon.
      process.stdout.write(`${line('◇ Lynkr', { color: OFFLINE_COLOR })}\n---\nlynkr tray failed: ${clean(err.message)}\n`);
    }
    return;
  }

  try {
    if (opts.mode === 'install') {
      const { app, file, replaced, envPath } = install(opts);
      console.log(`Installed the Lynkr menu-bar plugin${app ? ` for ${app}` : ''}: ${file}`);
      if (replaced.length) console.log(`Replaced: ${replaced.join(', ')}`);
      if (fs.existsSync(envPath)) {
        console.log(`It reads PORT and opens settings from ${envPath}.`);
      } else {
        console.log(`Note: there is no .env in ${path.dirname(envPath)}, so the plugin will look for Lynkr on`);
        console.log(`port ${DEFAULT_PORT} unless LYNKR_PORT or PORT is set. Re-run from the directory that holds Lynkr's .env.`);
      }
      if (app === 'xbar') console.log("If the item doesn't appear, choose Refresh all in xbar's menu.");
    } else {
      const { dir, removed } = uninstall(opts);
      console.log(removed.length ? `Removed: ${removed.join(', ')}` : `No Lynkr plugin found in ${dir}.`);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

if (require.main === module || process.env._LYNKR_SUBCMD === 'tray') main();

module.exports = {
  renderMenu,
  resolvePort,
  detectPluginDir,
  buildPluginScript,
  resolveNodePath,
  install,
  uninstall,
  parseArgs,
  TIER_COLORS,
};
