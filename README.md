# opencode-auto-continue

Automatically sends a prompt when an OpenCode session goes idle. Activation is
**per chat**: turning it on for one session never turns it on for another, and
each chat has its own control in OpenCode Desktop.

A V2 port of [`hjzccc/opencode-auto-continue`](https://github.com/hjzccc/opencode-auto-continue),
which is a V1 plugin and does not run on OpenCode 2.x. This version targets the
V2 plugin API and adds a Desktop GUI.

## Why this exists

Measured on OpenCode 2.0.22 / 2.2.6 / 2.3.2, loading each package and reading
`/api/plugin`:

| package | result |
| --- | --- |
| `opencode-auto-continue` (hjzccc, 0.1.1) | **failed**: "Plugin must export a default definition with an id and an effect or setup function" |
| `@dracondev/opencode-auto-continue` | **failed**: same |
| `@voladors/opencode-auto-continue` | **failed**: same |
| `bacluc-opencode-keep-running` | **failed**: same |
| `opencode-auto-resume` | loads, no GUI |

`opencode-keep-running` is also deprecated by its author. Every `auto-continue`
build is a V1 plugin, so none of them run on OpenCode 2.

## Install

Clone this repository anywhere and point `plugins` at the directory:

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "plugins": ["/absolute/path/to/opencode-auto-continue"]
}
```

No build or dependency installation is needed to use the plugin. Version 2.2
targets OpenCode Desktop 2.6.5 (GUI contract 1.22). Desktop now loads
`gui/plugin.toml` and `gui/init.ts` directly. It no longer loads the old
Electron `.cjs` interface.

If upgrading an existing checkout, keep your current plugin path and settings.
Approve **Auto Continue** when Desktop prompts, or enable it under **Settings >
Extensions > Plugins** on the local server. The `server-rpc` permission lets the
controls read and update settings through the server plugin. Desktop can ask
again when the plugin files change.

## Turn it on per chat

Each top-level chat on the local server gets a pill above its composer:

```
[ Auto continue off ]
```

Click it, then **Turn on for this session** or **Turn on and ignore subagents**.
While enabled, the menu lets you switch between **Ignore subagents for this
session** and **Wait for subagents again**.

- **Immediate:** an already-idle chat is armed right away; a running chat is
  left alone until its next idle.
- **Subagent aware by default:** a chat waits while it or any of its child
  sessions is still running, because the child can still feed results back.
- **Ignore subagents:** per chat, for cases where you want the parent to keep
  going regardless. Subagent sessions themselves are never continued.

Other ways to reach the same switch:

- Command palette: **Toggle Auto Continue for this session**.
- RPC `auto-continue.settings/setSession` with
  `{ sessionID, enabled, ignoreSubagents? }`.
- Settings > Auto Continue: counts, **Turn all off**, and live diagnostics.

## Usage limits

When OpenCode reports a rate limit (HTTP 429), exhausted quota, or usage limit,
Auto Continue cancels pending prompts for that chat. The composer shows
**Auto continue paused** and its menu shows the earliest retry time in UTC.
Ignoring subagents leaves the usage pause in effect.

- If the provider supplies a reset time or retry delay, the plugin waits for it.
- Otherwise, **Settings > Auto Continue > Usage limit retry interval** sets the
  wait. Enter whole minutes, hours, or days, for example `30m`, `2h`, or `1d`.
  The default is `15m`. A number without a unit means minutes.
- After the wait, the next idle check and normal cooldown allow one configured
  prompt. This is a real model request and counts toward the consecutive limit.
  Another usage error starts a new wait. A successful turn, including a manual
  message, clears the pause.

The plugin relies on provider errors reported by OpenCode. It does not query
account balances or change OpenCode's own retry policy. Other chats keep their
own schedules. The plugin saves pause timestamps with the chat's settings so a
reload preserves the wait. Disabling the chat removes those settings.

## The consecutive limit

A **burst** is the run of automatic prompts after your last message.

- Hitting `maxConsecutive` stops the burst; the session stays enabled.
- **One message from you resets the burst**, so raising the limit is not
  needed after you reply.
- **Changing the limit also restarts a stopped burst**, so raising it takes
  effect immediately.
- Disabling and re-enabling a chat starts a fresh burst.

The reset uses the `prompt` hook (any admitted prompt that is not the plugin's
own, with a 2 s grace window), plus `session.status` busy events as a fallback.
A chat is never left permanently stuck at the cap because an event was missed.

## Triggers

A continue is armed by whichever happens first:

1. the `experimental.idle` hook — authoritative; it reports `background` work
   (running subagents and shells) and the server re-runs it when that work
   finishes
2. `session.status` → `idle`
3. `session.idle`
4. a server-side sweep every 15 s (option `heartbeatMs`)

`session.idle` is not emitted reliably on every build, so the hook and the
sweep carry the feature. Before sending, the engine re-checks `time.busy` vs
`time.idle`, the background count, and a fresh child list.

A hook-reported subagent count is only trusted for 10 s (option
`backgroundTrustMs`) and is then re-verified, so a stale observation cannot
block a chat forever. A new message from you also clears it.

**One instance per location.** OpenCode loads the plugin once per location and
every instance receives every location's events. Each instance ignores events
and sessions from other locations, so only the owner of a chat can act.

## Settings

**Settings > Auto Continue** holds the shared defaults:

| Setting | Default | Meaning |
| --- | --- | --- |
| Continue message | `continue` | Text sent to the agent |
| Delay (seconds) | 10 | Wait after idle before sending |
| Consecutive limit | 5 | Automatic prompts per burst (1–100000) |
| Usage limit retry interval | `15m` | Wait when no reset is reported (1 minute to 365 days) |

Files: `~/.config/opencode/auto-continue.json`
(`$XDG_CONFIG_HOME/opencode/auto-continue.json` when set).

```json
{
  "message": "continue",
  "cooldownMs": 10000,
  "maxConsecutive": 5,
  "usageRetryMinutes": 15,
  "sessions": {
    "ses_abc123": { "ignoreSubagents": false }
  }
}
```

The older array form (`"sessions": ["ses_abc123"]`) is still read and is
migrated on the next write.

## Diagnostics

Settings > Auto Continue > Status shows exactly why something did or did not
fire:

- **Engine events** — events received since the server loaded the plugin. Zero
  means the stream is not reaching it.
- **Last event / idle / sent at**
- **Last action** — e.g. `armed ses_… in 10s`, `sent "continue" (2/5)`,
  `waiting ses_…: subagent ses_… running`, `burst reset for ses_…`.

## Development

```sh
bun install
bun run typecheck
bun test
```

Layout:

```
server.ts             server part: idle detection, per-chat gate, cooldown, burst cap
usage.ts              provider usage errors and retry timing
rpc.ts                RPC contract shared by both parts
gui/plugin.toml       Desktop manifest and capabilities
gui/init.ts           Desktop GUI: composer pill, palette commands, settings page
test/engine.test.ts   state-machine tests
test/gui.test.ts      Desktop controls and RPC tests
test/usage.test.ts    usage-limit detection and reset times
```

## License

MIT
