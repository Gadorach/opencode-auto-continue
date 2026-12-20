import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import type { AutoContinueState } from "../rpc"

function intervalLabel(minutes: number) {
  if (minutes % 1440 === 0) return `${minutes / 1440}d`
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return `${minutes}m`
}

function intervalMinutes(text: string) {
  const match = /^(\d+)\s*([mhd]?)$/.exec(text.trim().toLowerCase())
  if (!match) return 0
  return Number(match[1]) * (match[2] === "d" ? 1440 : match[2] === "h" ? 60 : 1)
}

export default plugin.defineWindow((ctx) => {
  const server = ctx.GetService("Server")
  const sessions = ctx.GetService("Sessions")
  const layout = ctx.GetService("Layout")
  const toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal()
  const message = ctx.CreateEditor()
  const delay = ctx.CreateEditor()
  const limit = ctx.CreateEditor()
  const usageRetry = ctx.CreateEditor()
  let state: AutoContinueState | undefined
  let error = ""
  let writing = false
  let request = 0

  function syncEditors(next: AutoContinueState) {
    message.SetText(next.message)
    delay.SetText(String(next.cooldownMs / 1000))
    limit.SetText(String(next.maxConsecutive))
    usageRetry.SetText(intervalLabel(next.usageRetryMinutes ?? 15))
  }

  // Scope the RPC to the owning location so enabling an idle chat arms it immediately.
  async function call(method: "get" | "setSession" | "set", input: object, directory?: string) {
    const result = await server.RpcAsync("auto-continue.settings", method, input, {
      server: "local",
      directory: directory || sessions.Routed()?.directory,
    })
    if (!result.ok) throw new Error(result.json?.message || result.error || `HTTP ${result.status}`)
    const next = result.json?.output ?? result.json
    if (!Array.isArray(next?.sessions) || !Array.isArray(next?.ignoreSubagents) || !next.debug) {
      throw new Error("Invalid response from the Auto Continue server plugin.")
    }
    return next as AutoContinueState
  }

  async function refresh() {
    if (writing || !server.IsLocal()) return
    const ticket = ++request
    try {
      const next = await call("get", {})
      if (ticket !== request) return
      // Polling must leave any unsaved changes alone.
      if (!state || (message.Text() === state.message && delay.Text() === String(state.cooldownMs / 1000)
        && limit.Text() === String(state.maxConsecutive)
        && usageRetry.Text() === intervalLabel(state.usageRetryMinutes ?? 15))) syncEditors(next)
      state = next
      error = ""
    } catch (cause) {
      if (ticket !== request) return
      error = String(cause)
    }
    changed.Fire()
  }

  async function write(action: () => Promise<void>) {
    if (writing || !server.IsLocal()) return
    ++request
    writing = true
    changed.Fire()
    try {
      await action()
      error = ""
    } catch (cause) {
      error = String(cause)
      toast.Error("Auto Continue", error)
    } finally {
      writing = false
      changed.Fire()
    }
  }

  function setSession(sessionID: string, directory: string, enabled: boolean, ignoreSubagents?: boolean) {
    return write(async () => {
      const input = ignoreSubagents === undefined ? { sessionID, enabled } : { sessionID, enabled, ignoreSubagents }
      state = await call("setSession", input, directory)
    })
  }

  function save() {
    const text = message.Text().trim()
    const seconds = Number(delay.Text())
    const maxConsecutive = Number(limit.Text())
    const usageRetryMinutes = intervalMinutes(usageRetry.Text())
    if (usageRetryMinutes < 1 || usageRetryMinutes > 525600) {
      toast.Error("Auto Continue", "Use a retry interval from 1m to 365d, such as 30m, 2h or 1d.")
      return
    }
    if (!text || !(seconds >= 1 && seconds <= 600) || !Number.isInteger(maxConsecutive)
      || maxConsecutive < 1 || maxConsecutive > 100000) {
      toast.Error("Auto Continue", "Enter a message, a delay of 1–600 seconds and a whole limit of 1–100000.")
      return
    }
    return write(async () => {
      state = await call("set", { message: text, cooldownMs: Math.round(seconds * 1000), maxConsecutive, usageRetryMinutes })
      syncEditors(state)
      toast.Success("Auto Continue settings saved")
    })
  }

  const settings = () => layout.OpenSettings("auto-continue")
  ctx.AddComposerPill({
    id: "session",
    order: 40,
    show: ({ sessionId, directory }) => {
      changed.Version()
      if (!sessionId || !server.IsLocal() || sessions.Get(sessionId)?.parentId) return
      const on = state?.sessions.includes(sessionId) === true
      const pause = state?.usagePauses?.find(p => p.sessionID === sessionId)
      const ignoring = state?.ignoreSubagents.includes(sessionId) === true
      const rows: ComposerPillRow[] = []
      if (!writing && state && !error) {
        rows.push({
          id: "toggle",
          label: on ? "Turn off for this session" : "Turn on for this session",
          run: () => setSession(sessionId, directory, !on),
        })
        rows.push({
          id: "ignore-subagents",
          label: !on ? "Turn on and ignore subagents"
            : ignoring ? "Wait for subagents again" : "Ignore subagents for this session",
          run: () => setSession(sessionId, directory, true, !ignoring),
        })
        if (pause) rows.push({
          id: "usage-pause",
          label: "Usage limit · retry after",
          detail: new Date(pause.retryAt).toISOString().slice(0, 16).replace("T", " ") + " UTC",
        })
      } else if (!writing) {
        rows.push({ id: "refresh", label: "Retry connection", run: refresh })
      }
      rows.push({ id: "settings", label: "Auto Continue settings…", run: settings })
      return {
        label: error ? "Auto continue unavailable" : writing || !state ? "Auto continue…"
          : pause ? "Auto continue paused" : on ? "Auto continue on" : "Auto continue off",
        icon: on ? "circle-check" : undefined,
        tone: pause ? "warning" : on ? "success" : undefined,
        rows,
      }
    },
  })
  ctx.AddCommand({
    id: "toggle-session",
    title: "Toggle Auto Continue for this session",
    group: "Auto Continue",
    requiresSession: true,
    enabled: () => {
      changed.Version()
      return server.IsLocal() && !!state && !writing && !error && !sessions.Routed()?.parentId
    },
    run: () => {
      const session = sessions.Routed()
      if (session && !session.parentId && state) {
        return setSession(session.id, session.directory, !state.sessions.includes(session.id))
      }
    },
  })
  ctx.AddCommand({ id: "settings", title: "Open Auto Continue settings", run: settings })

  ctx.AddSettingsPage({
    id: "auto-continue",
    title: "Auto Continue",
    description: "Use the Auto continue control above a chat’s message box to turn it on for that chat.",
    entries: [
      { id: "message", title: "Continue message" },
      { id: "delay", title: "Delay (seconds)" },
      { id: "limit", title: "Consecutive limit" },
      { id: "usage-retry", title: "Usage limit retry interval" },
      { id: "sessions", title: "Enabled chats" },
    ],
    render: (view) => {
      const version = [changed.Version(), message.Version(), delay.Version(), limit.Version(), usageRetry.Version(), server.IsLocal()].join(":")
      return view.Memo("settings", version, () => {
        if (!server.IsLocal()) return ui.text("Select the local OpenCode server to manage Auto Continue.")
        const retry = ui.button({ text: "Refresh", disabled: writing, onPress: view.Handler(refresh) })
        if (!state) return ui.col({ gap: 12 }, [ui.text(error || "Loading settings…"), retry])
        const { debug, sessions: ids, ignoreSubagents } = state
        const field = (editor: Editor, w: number) =>
          ui.field({ editor, w, disabled: writing, onSubmit: view.Handler(save) })
        return ui.col({ w: "full", gap: 16 }, [
          error ? ui.text(error, { color: "status-danger" }) : null,
          ui.settingsList({ title: "Defaults" }, [
            ui.settingsRow({ id: "message", title: "Continue message" }, field(message, 220)),
            ui.settingsRow({ id: "delay", title: "Delay (seconds)", description: "Wait 1–600 seconds after idle." }, field(delay, 100)),
            ui.settingsRow({ id: "limit", title: "Consecutive limit", description: "Sending a message yourself resets the count." }, field(limit, 100)),
            ui.settingsRow({
              id: "usage-retry",
              title: "Usage limit retry interval",
              description: "Wait for the provider’s reset. If unknown, retry with one prompt every 15m, 2h, 1d, etc.",
            }, field(usageRetry, 100)),
          ]),
          ui.row({ gap: 8 }, [
            ui.button({ text: "Save", disabled: writing, onPress: view.Handler(save) }),
            retry,
          ]),
          ui.settingsList({ title: "Sessions" }, [
            ui.settingsRow({ id: "sessions", title: `Enabled chats: ${ids.length}`, description: `Ignoring subagents: ${ignoreSubagents.length} · Paused for usage: ${state.usagePauses?.length ?? 0}` },
              ui.button({
                text: "Turn all off",
                disabled: writing || !ids.length,
                onPress: view.Handler(() => write(async () => {
                  for (const sessionID of ids) state = await call("setSession", { sessionID, enabled: false })
                })),
              })),
          ]),
          ui.settingsList({ title: "Status" }, [
            ui.settingsRow({ id: "events", title: "Engine events", description: String(debug.eventsSeen) }),
            ui.settingsRow({ id: "event", title: "Last event", description: debug.lastEventAt || "None yet" }),
            ui.settingsRow({ id: "idle", title: "Last idle", description: debug.lastIdleAt || "None yet" }),
            ui.settingsRow({ id: "sent", title: "Last sent", description: debug.lastSentAt || "None yet" }),
            ui.settingsRow({ id: "action", title: "Last action", description: debug.lastAction }),
          ]),
        ])
      })
    },
  })
  server.Connected.Connect((connected) => { if (connected) void refresh() })
  sessions.RoutedChanged.Connect(() => void refresh())
  setInterval(refresh, 20000)
  void refresh()
})
