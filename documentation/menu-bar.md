# Menu-Bar Icon

`lynkr tray` puts Lynkr's routing state in the macOS menu bar or the GNOME top
panel. The title shows the model that served the last request, in the colour
of its routing tier. The menu shows the tier decision, today's spend, the
`TIER_*` routing rules, and shortcuts to the dashboard and to your `.env`.

```
◆ minimax-m3:cloud                         ← title, coloured by tier
├─ MEDIUM → minimax-m3:cloud (ollama) · pinned
├─ Last request 2 min ago
├─ Today $0.06 · cache 67%
├─ Routing tiers ▸  SIMPLE → ollama:qwen3:8b
│                   MEDIUM → ollama:minimax-m3:cloud
│                   COMPLEX → openrouter:anthropic/claude-sonnet-4.5
│                   REASONING → databricks:databricks-claude-opus-4-6
├─ Open dashboard
├─ Edit settings (.env)
└─ Refresh
```

Tier colours match the dashboard: SIMPLE green, MEDIUM blue, COMPLEX amber,
REASONING purple. `· pinned` means the request reused the conversation's
sticky session pin instead of a fresh routing decision. When Lynkr isn't
running, the title is a grey `◇ Lynkr`.

The menu comes from a small plugin that a free menu-bar app runs every few
seconds. Lynkr itself needs no extra dependencies.

| Platform | Menu-bar app |
|----------|--------------|
| macOS | [SwiftBar](https://github.com/swiftbar/SwiftBar) or [xbar](https://xbarapp.com) (`brew install --cask swiftbar` / `brew install --cask xbar`) |
| Linux (GNOME) | [Argos](https://github.com/p-e-w/argos) extension |

Windows isn't supported. Use the [dashboard](../README.md#built-in-dashboard)
or the [Claude Code status line](../README.md#status-line-for-claude-code)
there instead.

---

## Setup

1. Install one of the apps above and start it once. SwiftBar asks you to pick
   a plugin folder on first launch.
2. From the directory that holds Lynkr's `.env` (where you run `lynkr`), run:

   ```bash
   lynkr tray --install
   ```

   This finds the app's plugin folder (SwiftBar's chosen folder, then
   `~/Library/Application Support/xbar/plugins`, or `~/.config/argos`) and
   writes `lynkr.10s.sh` there.

The icon appears within a few seconds. In xbar, choose **Refresh all** if it
doesn't.

| Option | Default | Description |
|--------|---------|-------------|
| `--dir <dir>` | detected | Plugin folder to install into (for example a custom SwiftBar folder) |
| `--interval <time>` | `10s` | Refresh interval: a number plus `s`, `m`, `h` or `d` |

Run `lynkr tray --install` again after you move Lynkr or switch Node versions.
The plugin stores absolute paths, because menu-bar apps run plugins with a
minimal `PATH`. Re-installing replaces the earlier plugin, including one
written with a different interval.

To remove the icon:

```bash
lynkr tray --uninstall        # add --dir <dir> if you installed with --dir
```

Both commands only touch plugin files that `lynkr tray --install` wrote.

---

## How it works

On each refresh the plugin runs `lynkr tray` in the directory you installed
from. `lynkr tray` then:

- makes one request to `http://127.0.0.1:<port>/dashboard/api/statusline`
  with a 1-second timeout. This is the same endpoint `lynkr-statusline` uses,
  and its response includes the `TIER_*` map (`null` when tier routing is off);
- prints the menu in the BitBar plugin format that SwiftBar, xbar and Argos
  share;
- always exits 0. A stopped or unreachable proxy shows the offline item, never
  a plugin error.

The port is the first of these that is set:

1. `LYNKR_PORT` (shared with `lynkr-statusline`)
2. `PORT` in the `.env` next to the plugin
3. `PORT` in the environment
4. `8081`

Run `lynkr tray` in a terminal to see exactly what the menu-bar app receives.

---

## Changing settings from the menu

**Edit settings (.env)** opens the `.env` in your text editor: `open -t` on
macOS, `xdg-open` on Linux. The item only appears when that file exists.

With `HOT_RELOAD_ENABLED=true` (the default), Lynkr reloads the `TIER_*`
routing rules, provider API keys and provider models when you save the file.
The **Routing tiers** submenu shows the new rules on the next refresh. Other
settings take effect after `lynkr restart`.

**Open dashboard** opens `/dashboard` for spend, routing accuracy, request
logs and provider health.

---

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `No menu-bar plugin folder found` | Install and start SwiftBar, xbar or Argos first, or pass `--dir <plugin folder>` |
| Icon stays grey (`◇ Lynkr`) while Lynkr runs | The plugin is checking the wrong port. Set `PORT` in the `.env` in the install directory, or re-install from the directory that holds the `.env` you start Lynkr with |
| `Status unavailable (HTTP 500)` | The proxy is up but its telemetry store isn't. Check the Lynkr logs |
| `Tier routing off` | Set all four `TIER_*` values; partial tier configs disable tier routing |
| Plugin error after a Node upgrade | Run `lynkr tray --install` again so the plugin points at the current `node` |
