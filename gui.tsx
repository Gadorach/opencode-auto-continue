/**
 * OpenCode Desktop GUI part for opencode-auto-continue.
 *
 * Activation is per session, so the control lives in each chat: a composer pill
 * in every session (plus a palette command for the routed session). The
 * Settings page only holds the shared defaults and a way to switch every
 * session off.
 */

import { Command, ComposerPill, Plugin, SettingsPage, usePlugin } from "@opencode/plugin/gui"
import { createEffect, createSignal, Show } from "solid-js"
import { AutoContinueRpc } from "./rpc.ts"

type Defaults = { message: string; cooldownMs: number; maxConsecutive: number }

const [enabledSessions, setEnabledSessions] = createSignal<Record<string, boolean>>({})
const [ignoreSubagents, setIgnoreSubagents] = createSignal<Record<string, boolean>>({})
const [defaults, setDefaults] = createSignal<Defaults>({
  message: "continue",
  cooldownMs: 10_000,
  maxConsecutive: 5,
})
const [status, setStatus] = createSignal({
  eventsSeen: 0,
  lastEventAt: "",
  lastIdleAt: "",
  lastSentAt: "",
  lastAction: "",
})
const [loaded, setLoaded] = createSignal(false)
const [error, setError] = createSignal("")

function applyState(state: any) {
  const next: Record<string, boolean> = {}
  for (const sessionID of state?.sessions ?? []) {
    if (typeof sessionID === "string") next[sessionID] = true
  }
  setEnabledSessions(next)

  const ignoring: Record<string, boolean> = {}
  for (const sessionID of state?.ignoreSubagents ?? []) {
    if (typeof sessionID === "string") ignoring[sessionID] = true
  }
  setIgnoreSubagents(ignoring)

  setDefaults({
    message: typeof state?.message === "string" ? state.message : "continue",
    cooldownMs: Number(state?.cooldownMs ?? 10000),
    maxConsecutive: Number(state?.maxConsecutive ?? 5),
  })
  setLoaded(true)
  setStatus({
    eventsSeen: Number(state?.debug?.eventsSeen ?? 0),
    lastEventAt: String(state?.debug?.lastEventAt ?? ""),
    lastIdleAt: String(state?.debug?.lastIdleAt ?? ""),
    lastSentAt: String(state?.debug?.lastSentAt ?? ""),
    lastAction: String(state?.debug?.lastAction ?? ""),
  })
}

async function load(ctx: any) {
  try {
    // `get({})`, not `get()`: a no-argument call omits the body and the RPC
    // rejects the missing input object with HTTP 400.
    applyState(await ctx.client.rpc(AutoContinueRpc).get({}))
    setError("")
  } catch (cause) {
    setError(cause instanceof Error ? cause.message : String(cause))
  }
}

function isEnabled(sessionID: string) {
  return enabledSessions()[sessionID] === true
}

function isIgnoringSubagents(sessionID: string) {
  return ignoreSubagents()[sessionID] === true
}

async function setSession(
  ctx: any,
  sessionID: string,
  enabled: boolean,
  ignoreSubagentsValue?: boolean,
) {
  // Optimistic: the pill answers immediately, and the server response resyncs.
  const optimistic = { ...enabledSessions() }
  const ignoring = { ...ignoreSubagents() }
  if (enabled) optimistic[sessionID] = true
  else delete optimistic[sessionID]
  if (enabled && ignoreSubagentsValue !== undefined) {
    if (ignoreSubagentsValue) ignoring[sessionID] = true
    else delete ignoring[sessionID]
  }
  if (!enabled) delete ignoring[sessionID]
  setEnabledSessions(optimistic)
  setIgnoreSubagents(ignoring)

  try {
    applyState(
      await ctx.client.rpc(AutoContinueRpc).setSession({
        sessionID,
        enabled,
        ...(ignoreSubagentsValue === undefined ? {} : { ignoreSubagents: ignoreSubagentsValue }),
      }),
    )
    setError("")
  } catch (cause) {
    setError(cause instanceof Error ? cause.message : String(cause))
    void load(ctx)
  }
}

async function setDefaultsRemote(ctx: any, patch: Partial<Defaults>) {
  const current = defaults()
  const seconds = Number((patch.cooldownMs ?? current.cooldownMs) / 1000)
  const limit = Number(patch.maxConsecutive ?? current.maxConsecutive)
  const next: Defaults = {
    message: (patch.message ?? current.message).trim() || "continue",
    cooldownMs: Math.round((Number.isFinite(seconds) && seconds > 0 ? seconds : 10) * 1000),
    maxConsecutive: Math.round(Number.isFinite(limit) && limit > 0 ? limit : 5),
  }
  try {
    applyState(await ctx.client.rpc(AutoContinueRpc).set(next))
    setError("")
  } catch (cause) {
    setError(cause instanceof Error ? cause.message : String(cause))
  }
}

async function disableAll(ctx: any) {
  const ids = Object.keys(enabledSessions())
  for (const sessionID of ids) {
    await setSession(ctx, sessionID, false)
  }
}

function AutoContinueSettings(props: { target?: string }) {
  const ctx: any = usePlugin()
  const ui = ctx.ui

  const [message, setMessage] = createSignal("")
  const [cooldown, setCooldown] = createSignal("10")
  const [limit, setLimit] = createSignal("5")
  const [saving, setSaving] = createSignal(false)

  // Seed the inputs once the first load lands, then leave the user's edits
  // alone even though the background refresh keeps updating `defaults`.
  let seeded = false
  createEffect(() => {
    if (seeded || !loaded()) return
    seeded = true
    const current = defaults()
    setMessage(current.message)
    setCooldown(String(Math.round(current.cooldownMs / 1000)))
    setLimit(String(current.maxConsecutive))
  })

  const save = async () => {
    setSaving(true)
    try {
      await setDefaultsRemote(ctx, {
        message: message(),
        cooldownMs: Number(cooldown()) * 1000,
        maxConsecutive: Number(limit()),
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <ui.SettingsLayout
      title={ctx.t("title")}
      description={ctx.t("description")}
      actions={
        <ui.Button variant="contrast" busy={saving()} onClick={() => void save()}>
          {ctx.t("save")}
        </ui.Button>
      }
    >
      <ui.SettingsSection title={ctx.t("section.defaults")}>
        <ui.SettingsRow
          id="auto-continue-message"
          title={ctx.t("message")}
          description={ctx.t("message.description")}
        >
          <ui.TextInput
            label={ctx.t("message")}
            placeholder="continue"
            value={message()}
            onInput={setMessage}
            onSubmit={() => void save()}
          />
        </ui.SettingsRow>

        <ui.SettingsRow
          id="auto-continue-cooldown"
          title={ctx.t("cooldown")}
          description={ctx.t("cooldown.description")}
        >
          <ui.TextInput
            label={ctx.t("cooldown")}
            value={cooldown()}
            onInput={setCooldown}
            onSubmit={() => void save()}
          />
        </ui.SettingsRow>

        <ui.SettingsRow
          id="auto-continue-max"
          title={ctx.t("maxConsecutive")}
          description={ctx.t("maxConsecutive.description")}
        >
          <ui.TextInput
            label={ctx.t("maxConsecutive")}
            value={limit()}
            onInput={setLimit}
            onSubmit={() => void save()}
          />
        </ui.SettingsRow>
      </ui.SettingsSection>

      <ui.SettingsSection
        title={ctx.t("section.sessions")}
        footer={<span>{ctx.t("sessions.footer")}</span>}
      >
        <ui.SettingsRow
          id="auto-continue-sessions"
          title={ctx.t("sessions.enabled")}
          description={ctx.t("sessions.enabled.description")}
        >
          <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
            <span>{String(Object.keys(enabledSessions()).length)}</span>
            <Show when={Object.keys(enabledSessions()).length > 0}>
              <ui.Button variant="ghost" onClick={() => void disableAll(ctx)}>
                {ctx.t("sessions.disableAll")}
              </ui.Button>
            </Show>
          </div>
        </ui.SettingsRow>
        <ui.SettingsRow title={ctx.t("sessions.how")} description={ctx.t("sessions.how.description")} />
        <ui.SettingsRow
          id="auto-continue-ignore"
          title={ctx.t("sessions.ignore")}
          description={ctx.t("sessions.ignore.description")}
        >
          <span>{String(Object.keys(ignoreSubagents()).length)}</span>
        </ui.SettingsRow>
        <Show when={error()}>
          <ui.SettingsRow
            title={<span style={{ color: "var(--v2-text-danger, #e5484d)" }}>{error()}</span>}
          />
        </Show>
      </ui.SettingsSection>

      <ui.SettingsSection title={ctx.t("section.status")} footer={<span>{ctx.t("status.footer")}</span>}>
        <ui.SettingsRow title={ctx.t("status.events")} description={ctx.t("status.events.description")}>
          <span>
            {status().eventsSeen === 0 ? ctx.t("status.waiting") : String(status().eventsSeen)}
          </span>
        </ui.SettingsRow>
        <ui.SettingsRow title={ctx.t("status.lastEvent")}>
          <span>{status().lastEventAt || ctx.t("status.none")}</span>
        </ui.SettingsRow>
        <ui.SettingsRow title={ctx.t("status.lastIdle")}>
          <span>{status().lastIdleAt || ctx.t("status.none")}</span>
        </ui.SettingsRow>
        <ui.SettingsRow title={ctx.t("status.lastSent")}>
          <span>{status().lastSentAt || ctx.t("status.none")}</span>
        </ui.SettingsRow>
        <ui.SettingsRow
          id="auto-continue-action"
          title={ctx.t("status.lastAction")}
          description={ctx.t("status.lastAction.description")}
        >
          <span>{status().lastAction || ctx.t("status.none")}</span>
        </ui.SettingsRow>
      </ui.SettingsSection>
    </ui.SettingsLayout>
  )
}

const definition = Plugin.define({
  i18n: {
    en: {
      title: "Auto Continue",
      description:
        "Continue a session automatically when it goes idle. Turn it on per chat, from that chat's composer pill.",
      save: "Save",
      "section.defaults": "Defaults",
      "section.sessions": "Sessions",
      "section.status": "Status",
      "status.events": "Engine events",
      "status.events.description": "Events the engine has received since the server last loaded it.",
      "status.waiting": "waiting for the first event",
      "status.lastEvent": "Last event at",
      "status.lastIdle": "Last idle at",
      "status.lastSent": "Last sent at",
      "status.lastAction": "Last action",
      "status.lastAction.description": "What the engine did most recently, or why it skipped.",
      "status.none": "none yet",
      "status.footer":
        "If events stay at zero the plugin is not receiving the session stream. If the action says it skipped, that reason is the blocker.",
      message: "Continue message",
      "message.description": "Text sent to the agent when an enabled session goes idle.",
      cooldown: "Delay (seconds)",
      "cooldown.description": "Wait this long after a session goes idle before sending.",
      maxConsecutive: "Consecutive limit",
      "maxConsecutive.description":
        "Stop after this many automatic prompts. Sending a message yourself resets it.",
      "sessions.enabled": "Enabled chats",
      "sessions.enabled.description": "How many sessions currently auto-continue.",
      "sessions.disableAll": "Turn all off",
      "sessions.ignore": "Ignoring subagents",
      "sessions.ignore.description":
        "Chats that keep going even while their own subagents are still running.",
      "sessions.how": "Turn it on per chat",
      "sessions.how.description":
        'Use the "Auto continue" pill in a chat\'s composer, or run the palette command for the current session.',
      "sessions.footer":
        "Each chat is independent. Subagent sessions are never continued. Stored in ~/.config/opencode/auto-continue.json.",
      "pill.on": "Auto continue on",
      "pill.off": "Auto continue off",
      "pill.title": "Auto continue for this session",
      "pill.enable": "Turn on for this session",
      "pill.disable": "Turn off for this session",
      "pill.ignoreOn": "Ignore subagents for this session",
      "pill.ignoreOff": "Wait for subagents again",
      "pill.settings": "Auto Continue settings…",
      "command.toggle": "Toggle Auto Continue for this session",
      "command.settings": "Open Auto Continue settings",
    },
  },
  setup(ctx) {
    void load(ctx)
    // Keep several windows (and the settings page) in step. Cheap local call.
    const timer = setInterval(() => void load(ctx), 20_000)
    ;(timer as any)?.unref?.()

    // One control per chat: the pill lives in that session's composer row.
    ctx.add(ComposerPill, {
      id: "session",
      order: 40,
      show: (input: any) => {
        const sessionID = input?.session?.id
        if (!sessionID) return undefined
        const on = isEnabled(sessionID)
        const ignoring = isIgnoringSubagents(sessionID)
        return {
          label: on ? ctx.t("pill.on") : ctx.t("pill.off"),
          icon: on ? "circle-check" : undefined,
          tone: on ? "success" : undefined,
          title: ctx.t("pill.title"),
          rows: [
            {
              id: "toggle",
              label: on ? ctx.t("pill.disable") : ctx.t("pill.enable"),
              icon: on ? "circle-x" : "circle-check",
              run: () => {
                void setSession(ctx, sessionID, !on)
              },
            },
            ...(on
              ? [
                  {
                    id: "ignore-subagents",
                    label: ignoring ? ctx.t("pill.ignoreOff") : ctx.t("pill.ignoreOn"),
                    run: () => {
                      void setSession(ctx, sessionID, true, !ignoring)
                    },
                  },
                ]
              : []),
            {
              id: "settings",
              label: ctx.t("pill.settings"),
              run: () => ctx.layout.settings("auto-continue"),
            },
          ],
        }
      },
    })

    // Palette equivalent for whichever chat is routed.
    ctx.add(Command, (): any => {
      const session = ctx.sessions.current()
      if (!session) return undefined
      const on = isEnabled(session.id)
      return {
        id: "toggle-session",
        title: ctx.t("command.toggle"),
        keywords: "auto continue idle resume session",
        group: ctx.t("title"),
        section: "session",
        suggested: on,
        run: () => {
          void setSession(ctx, session.id, !on)
        },
      }
    })

    ctx.add(Command, (): any => ({
      id: "settings",
      title: ctx.t("command.settings"),
      keywords: "auto continue idle resume",
      group: ctx.t("title"),
      section: "general",
      run: () => ctx.layout.settings("auto-continue"),
    }))

    ctx.add(SettingsPage, {
      id: "auto-continue",
      icon: "status",
      get title() {
        return ctx.t("title")
      },
      get entries() {
        return [
          { id: "auto-continue-message", title: ctx.t("message") },
          { id: "auto-continue-cooldown", title: ctx.t("cooldown") },
          { id: "auto-continue-max", title: ctx.t("maxConsecutive") },
          { id: "auto-continue-sessions", title: ctx.t("sessions.enabled") },
        ]
      },
      render: (input: { target?: string }) => <AutoContinueSettings target={input.target} />,
    })

    return () => clearInterval(timer)
  },
})

export default definition
