/**
 * opencode-auto-continue (OpenCode V2 port)
 *
 * Sends a configurable prompt when a session goes idle, with a cooldown and a
 * per-burst cap so it cannot spin forever.
 *
 * Activation is PER SESSION. A session only auto-continues after it has been
 * enabled explicitly (Desktop: the control in that chat's composer, the
 * palette command, or the RPC); enabling one session never enables another.
 *
 * Ported from the V1 plugin of the same name (github.com/hjzccc/opencode-auto-continue)
 * because V1 plugin implementations do not run on OpenCode 2.x. This build
 * targets the V2 plugin API and ships a Desktop GUI control per session.
 *
 * The module deliberately has no runtime imports beyond node built-ins so the
 * host does not need to resolve `@opencode/plugin` for a local plugin directory.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { AutoContinueRpc, type AutoContinueDebug, type AutoContinueState } from "./rpc.ts"
import { retryAt, usagePause, type UsagePause } from "./usage.ts"

const DEFAULTS = {
  message: "continue",
  cooldownMs: 10_000,
  maxConsecutive: 5,
  usageRetryMinutes: 15,
}

/** Upper bound accepted from configuration. */
const MAX_CONSECUTIVE_LIMIT = 100_000

const MAX_SESSIONS = 500
const LOG_PREFIX = "[auto-continue]"

/** Default lifetime of a hook-reported background count before a re-check. */
const BACKGROUND_TRUST_MS = 10_000

const debug: AutoContinueDebug = {
  eventsSeen: 0,
  lastEventAt: "",
  lastIdleAt: "",
  lastSentAt: "",
  lastAction: "starting",
}

function note(action: string) {
  debug.lastAction = action
  try {
    console.log(`${LOG_PREFIX} ${action}`)
  } catch {
    // logging must never break the plugin
  }
}

function configPath() {
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config")
  return join(base, "opencode", "auto-continue.json")
}

function clampInt(value: unknown, min: number, max: number, fallback: number) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

type SessionOptions = { ignoreSubagents: boolean; usagePause?: UsagePause }
type Stored = {
  message: string
  cooldownMs: number
  maxConsecutive: number
  usageRetryMinutes: number
  sessions: Record<string, SessionOptions>
}

/**
 * Accepts the current object map and the original array form, so an existing
 * `auto-continue.json` keeps working after the upgrade.
 */
function normalizeSessions(value: unknown): Record<string, SessionOptions> {
  const out: Record<string, SessionOptions> = {}
  const add = (id: unknown, options: unknown) => {
    if (typeof id !== "string" || !id.trim()) return
    if (Object.keys(out).length >= MAX_SESSIONS) return
    const entry = (options && typeof options === "object" ? options : {}) as Record<string, unknown>
    out[id] = { ignoreSubagents: entry.ignoreSubagents === true }
    const pause = entry.usagePause as UsagePause | undefined
    if (pause && Number.isSafeInteger(pause.detectedAt) && pause.detectedAt > 0) {
      out[id].usagePause = { detectedAt: pause.detectedAt }
      if (pause.resetAt && Number.isSafeInteger(pause.resetAt) && pause.resetAt > pause.detectedAt) {
        out[id].usagePause.resetAt = pause.resetAt
      }
    }
  }

  if (Array.isArray(value)) {
    for (const id of value) add(id, undefined)
    return out
  }
  if (value && typeof value === "object") {
    for (const [id, options] of Object.entries(value as Record<string, unknown>)) add(id, options)
  }
  return out
}

function normalize(raw: unknown): Stored {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  return {
    message:
      typeof value.message === "string" && value.message.trim() ? value.message : DEFAULTS.message,
    cooldownMs: clampInt(value.cooldownMs, 1_000, 600_000, DEFAULTS.cooldownMs),
    maxConsecutive: clampInt(value.maxConsecutive, 1, MAX_CONSECUTIVE_LIMIT, DEFAULTS.maxConsecutive),
    usageRetryMinutes: clampInt(value.usageRetryMinutes, 1, 525600, DEFAULTS.usageRetryMinutes),
    sessions: normalizeSessions(value.sessions),
  }
}

function readSettings(): Stored {
  try {
    return normalize(JSON.parse(readFileSync(configPath(), "utf8")))
  } catch {
    return { ...DEFAULTS, sessions: {} }
  }
}

function writeSettings(input: unknown): Stored {
  const next = normalize(input)
  const file = configPath()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8")
  return next
}

function isEnabled(settings: Stored, sessionID: string) {
  return Object.prototype.hasOwnProperty.call(settings.sessions, sessionID)
}

function ignoresSubagents(settings: Stored, sessionID: string) {
  return settings.sessions[sessionID]?.ignoreSubagents === true
}

function paused(settings: Stored, sessionID: string) {
  const pause = settings.sessions[sessionID]?.usagePause
  return pause && retryAt(pause, settings.usageRetryMinutes) > Date.now()
}

function enabledIDs(settings: Stored) {
  return Object.keys(settings.sessions)
}

function ignoreIDs(settings: Stored) {
  return Object.keys(settings.sessions).filter((id) => settings.sessions[id].ignoreSubagents)
}

/** RPC shape: the on-disk map flattened into two id lists. */
function toState(settings: Stored): AutoContinueState {
  return {
    message: settings.message,
    cooldownMs: settings.cooldownMs,
    maxConsecutive: settings.maxConsecutive,
    usageRetryMinutes: settings.usageRetryMinutes,
    usagePauses: enabledIDs(settings).flatMap(sessionID => {
      const pause = settings.sessions[sessionID].usagePause
      return pause && paused(settings, sessionID)
        ? [{ sessionID, retryAt: retryAt(pause, settings.usageRetryMinutes) }]
        : []
    }),
    sessions: enabledIDs(settings),
    ignoreSubagents: ignoreIDs(settings),
    debug: { ...debug },
  }
}

/** `time.busy` starts a run; `time.idle` ends it. Running when busy is newer. */
function isRunning(info: any) {
  const busy = info?.time?.busy
  if (!busy) return false
  const started = new Date(busy).getTime()
  if (!Number.isFinite(started)) return false
  const ended = info?.time?.idle ? new Date(info.time.idle).getTime() : 0
  return started > (Number.isFinite(ended) ? ended : 0)
}

type SessionState = {
  generation: number
  consecutive: number
  /** The limit that stopped this burst, so a changed limit restarts it. */
  limitAtStop: number | undefined
  expectBusy: boolean
  checkedFailure?: number
  checking?: boolean
  /**
   * Timestamp until which an admitted prompt is assumed to be ours. The prompt
   * hook fires during admission, slightly outside our own await, so a short
   * grace window keeps the plugin from reading its own continue as user input.
   */
  sendingUntil: number
  /** Subagents the server reported as still running at the last idle. */
  background: number
  backgroundAt: number
  timer: ReturnType<typeof setTimeout> | undefined
}

export default {
  id: "auto-continue",
  async setup(ctx: any) {
    const sessions = new Map<string, SessionState>()
    const backgroundTrustMs = clampInt(
      ctx.options?.backgroundTrustMs,
      200,
      600_000,
      BACKGROUND_TRUST_MS,
    )

    debug.eventsSeen = 0
    debug.lastEventAt = ""
    debug.lastIdleAt = ""
    debug.lastSentAt = ""
    debug.lastAction = "starting"

    const myDirectory = ctx.location?.directory
    const myProject = ctx.location?.project?.canonical

    /**
     * The plugin is loaded once per location and every instance receives every
     * location's events. Only the instance that owns the session may act: its
     * session reads are the ones scoped to the session's own children.
     */
    const ownsDirectory = (directory: string | undefined) => {
      if (!directory) return true
      if (myDirectory && directory === myDirectory) return true
      if (myProject && directory === myProject) return true
      return !myDirectory && !myProject
    }
    const owns = (info: any) => ownsDirectory(info?.location?.directory)

    /**
     * A session with a running subagent is not "done": the child may still feed
     * results back into the parent. Returns the first running child, if any.
     */
    const firstRunningChild = async (sessionID: string): Promise<string | undefined> => {
      if (typeof ctx.session?.list !== "function") return undefined
      try {
        let cursor: unknown
        for (let page = 0; page < 5; page += 1) {
          const result = await ctx.session.list({
            parentID: sessionID,
            limit: 100,
            ...(cursor ? { cursor } : {}),
          })
          const items: any[] = result?.data ?? []
          const child = items.find((entry) => isRunning(entry))
          if (child?.id) return String(child.id)
          cursor = result?.cursor?.next
          if (!cursor) return undefined
        }
      } catch {
        return undefined
      }
      return undefined
    }

    const stateOf = (sessionID: string) => {
      let state = sessions.get(sessionID)
      if (!state) {
        state = {
          generation: 0,
          consecutive: 0,
          limitAtStop: undefined,
          expectBusy: false,
          sendingUntil: 0,
          background: 0,
          backgroundAt: 0,
          timer: undefined,
        }
        sessions.set(sessionID, state)
      }
      return state
    }

    const clearTimer = (state: SessionState) => {
      if (state.timer !== undefined) {
        clearTimeout(state.timer)
        state.timer = undefined
      }
    }

    // Persist only timestamps. The same failure can be reported by retry, step
    // and execution events, with reset information present on just one of them.
    const pauseForUsage = (sessionID: string, error: unknown, detectedAt = Date.now()) => {
      const pause = usagePause(error, detectedAt)
      if (!pause) return false
      const settings = readSettings()
      if (!isEnabled(settings, sessionID)) return false
      const previous = settings.sessions[sessionID].usagePause
      if (previous?.resetAt && previous.resetAt > detectedAt) {
        pause.resetAt = Math.max(previous.resetAt, pause.resetAt ?? 0)
      }
      const until = retryAt(pause, settings.usageRetryMinutes)
      if (until <= Date.now()) return false
      const state = stateOf(sessionID)
      state.generation++
      clearTimer(state)
      settings.sessions[sessionID].usagePause = pause
      writeSettings(settings)
      note(`usage limit for ${sessionID}: retry after ${new Date(until).toISOString()}`)
      return true
    }

    const clearUsagePause = (sessionID: string) => {
      const settings = readSettings()
      if (!settings.sessions[sessionID]?.usagePause) return
      delete settings.sessions[sessionID].usagePause
      writeSettings(settings)
      note(`usage available for ${sessionID}`)
    }

    // Recover a failure that happened before activation or while the plugin was
    // unloaded. Read context once per failed turn, never on ordinary idle turns.
    const checkFailure = async (sessionID: string, info: any, state: SessionState) => {
      if (info.outcome !== "failed" || !ctx.session.context) return false
      const at = new Date(info.time?.idle ?? info.time?.updated).getTime()
      if (!Number.isFinite(at) || at === state.checkedFailure) return false
      const result = await ctx.session.context({ sessionID })
      const messages: any[] = result?.data ?? result
      const latest = messages.slice().reverse().find(m => m.type === "idle" || m.type === "assistant")
      state.checkedFailure = at
      return pauseForUsage(sessionID, latest?.error, at)
    }

    /**
     * A burst ends at `maxConsecutive`. Raising the setting must resume the
     * session, so the cap is only honoured while it is the same value that
     * stopped the burst; any other value starts a fresh one.
     */
    const limitReached = (state: SessionState, settings: Stored, sessionID: string) => {
      if (state.consecutive < settings.maxConsecutive) return false
      if (state.limitAtStop === undefined) {
        state.limitAtStop = settings.maxConsecutive
        return true
      }
      if (state.limitAtStop !== settings.maxConsecutive) {
        state.consecutive = 0
        state.limitAtStop = undefined
        note(`burst reset for ${sessionID}: limit is now ${settings.maxConsecutive}`)
        return false
      }
      return true
    }

    const forget = (sessionID: string) => {
      const state = sessions.get(sessionID)
      if (state) clearTimer(state)
      sessions.delete(sessionID)
      const settings = readSettings()
      if (isEnabled(settings, sessionID)) {
        const next = { ...settings.sessions }
        delete next[sessionID]
        writeSettings({ ...settings, sessions: next })
      }
    }

    const fire = async (sessionID: string, generation: number) => {
      const state = stateOf(sessionID)
      if (state.generation !== generation) {
        note(`skip ${sessionID}: superseded`)
        return
      }

      const settings = readSettings()
      if (!isEnabled(settings, sessionID)) {
        note(`skip ${sessionID}: not enabled`)
        return
      }
      if (paused(settings, sessionID)) return
      if (limitReached(state, settings, sessionID)) {
        note(`skip ${sessionID}: consecutive limit ${settings.maxConsecutive}`)
        return
      }

      // Never continue a subagent session, never inject into a running turn,
      // and confirm it is still the same idle turn before sending anything.
      try {
        const info = await ctx.session.get({ sessionID })
        if (!info) {
          note(`skip ${sessionID}: session not found`)
          return
        }
        if (info.parentID) {
          note(`skip ${sessionID}: subagent session`)
          return
        }
        if (!owns(info)) {
          note(`skip ${sessionID}: other location (${info.location?.directory ?? "unknown"})`)
          return
        }
        if (isRunning(info)) {
          note(`skip ${sessionID}: still running`)
          return
        }
        if (!settings.sessions[sessionID].usagePause && await checkFailure(sessionID, info, state)) return
      } catch (error) {
        note(`skip ${sessionID}: lookup failed (${messageOf(error)})`)
        return
      }
      if (state.generation !== generation) {
        note(`skip ${sessionID}: superseded`)
        return
      }

      if (!ignoresSubagents(settings, sessionID)) {
        const backgroundFresh = state.background > 0 && Date.now() - state.backgroundAt < backgroundTrustMs
        if (backgroundFresh) {
          note(`skip ${sessionID}: ${state.background} subagent(s) still running`)
          return
        }
        state.background = 0

        const child = await firstRunningChild(sessionID)
        if (child) {
          note(`skip ${sessionID}: subagent ${child} running`)
          return
        }
        if (state.generation !== generation) {
          note(`skip ${sessionID}: superseded`)
          return
        }
      }

      // A limit, user prompt, disable or reload can arrive during the async checks.
      const current = readSettings()
      if (state.generation !== generation || sessions.get(sessionID) !== state ||
          !isEnabled(current, sessionID) || paused(current, sessionID)) return
      if (current.sessions[sessionID].usagePause) {
        // Reserve one retry. If its result never arrives, the heartbeat must
        // still respect the interval instead of sending on every sweep.
        current.sessions[sessionID].usagePause = { detectedAt: Date.now() }
        writeSettings(current)
      }
      state.consecutive += 1
      state.sendingUntil = Date.now() + 2_000
      state.expectBusy = true
      try {
        await ctx.session.prompt({ sessionID, text: settings.message })
        debug.lastSentAt = new Date().toISOString()
        note(`sent "${settings.message}" (${state.consecutive}/${settings.maxConsecutive})`)
      } catch (error) {
        state.expectBusy = false
        state.consecutive = Math.max(0, state.consecutive - 1)
        if (!pauseForUsage(sessionID, error)) note(`prompt failed: ${messageOf(error)}`)
      }
    }

    const schedule = (sessionID: string) => {
      const state = stateOf(sessionID)
      state.generation += 1
      // Seeing an idle means our own prompt already ran (or nothing has).
      state.expectBusy = false
      const generation = state.generation
      clearTimer(state)

      const settings = readSettings()
      // Per-session gate: the session must have been enabled explicitly.
      if (!isEnabled(settings, sessionID) || paused(settings, sessionID)) return
      if (limitReached(state, settings, sessionID)) {
        note(`skip ${sessionID}: consecutive limit ${settings.maxConsecutive}`)
        return
      }

      state.timer = setTimeout(() => {
        state.timer = undefined
        state.checking = true
        void fire(sessionID, generation)
          .catch(error => note(`continue failed: ${messageOf(error)}`))
          .finally(() => { state.checking = false })
      }, settings.cooldownMs)
      // Do not keep the process alive only for a pending continue.
      ;(state.timer as any)?.unref?.()
      note(`armed ${sessionID} in ${Math.round(settings.cooldownMs / 1000)}s`)
    }

    /** Enable-time kick: an already-idle session should continue without waiting for a new turn. */
    const scheduleIfIdle = async (sessionID: string) => {
      const settings = readSettings()
      try {
        const info = await ctx.session.get({ sessionID })
        if (!info || info.parentID) return
        if (!owns(info)) {
          note(`enabled ${sessionID}: other location, ignored here`)
          return
        }
        if (isRunning(info)) {
          note(`enabled ${sessionID}: will continue at its next idle`)
          return
        }
      } catch (error) {
        note(`enabled ${sessionID}: lookup failed (${messageOf(error)})`)
        return
      }

      if (!ignoresSubagents(settings, sessionID)) {
        const child = await firstRunningChild(sessionID)
        if (child) {
          note(`enabled ${sessionID}: waiting for subagent ${child}`)
          return
        }
      }
      schedule(sessionID)
    }

    const stateResponse = () => toState(readSettings())

    if (ctx.rpc?.register) {
      await ctx.rpc.register(AutoContinueRpc, {
        get: async () => stateResponse(),
        set: async (input: { message: string; cooldownMs: number; maxConsecutive: number; usageRetryMinutes?: number }) => {
          const current = readSettings()
          writeSettings({
            usageRetryMinutes: current.usageRetryMinutes,
            ...input,
            sessions: current.sessions,
          })
          // A new limit should be able to restart a stopped burst.
          for (const state of sessions.values()) state.limitAtStop = undefined
          return stateResponse()
        },
        setSession: async (input: {
          sessionID: string
          enabled: boolean
          ignoreSubagents?: boolean
        }) => {
          const settings = readSettings()
          const current = settings.sessions[input.sessionID]
          const next = { ...settings.sessions }

          if (input.enabled) {
            next[input.sessionID] = {
              ...current,
              ignoreSubagents: input.ignoreSubagents ?? current?.ignoreSubagents ?? false,
            }
          } else {
            delete next[input.sessionID]
          }
          writeSettings({ ...settings, sessions: next })

          if (input.enabled) {
            const state = stateOf(input.sessionID)
            if (!current) {
              // A fresh enable starts a fresh burst.
              state.consecutive = 0
              state.limitAtStop = undefined
            }
            note(
              `enabled ${input.sessionID}${input.ignoreSubagents ? " (ignoring subagents)" : ""}`,
            )
            await scheduleIfIdle(input.sessionID)
          } else {
            note(`disabled ${input.sessionID}`)
            const state = sessions.get(input.sessionID)
            if (state) {
              state.generation++
              state.checkedFailure = undefined
              clearTimer(state)
            }
          }
          return stateResponse()
        },
      })
    }

    // Authoritative idle signal: the server reports what background work is
    // still running (including subagents) just before a session idles, and it
    // re-runs this hook when that work finishes. This removes the race that a
    // timestamp/child-list check can lose.
    if (typeof ctx.session?.hook === "function") {
      try {
        await ctx.session.hook("experimental.idle", (event: any) => {
          const sessionID = event?.sessionID
          if (!sessionID) return
          const state = stateOf(sessionID)
          const subagents = (event.background ?? []).filter(
            (work: any) => work?.kind === "subagent",
          )
          state.background = subagents.length
          state.backgroundAt = Date.now()
          if (subagents.length > 0 && !ignoresSubagents(readSettings(), sessionID)) {
            clearTimer(state)
            note(`waiting ${sessionID}: ${subagents.length} subagent(s) running`)
            return
          }
          schedule(sessionID)
        })
      } catch (error) {
        note(`idle hook unavailable: ${messageOf(error)}`)
      }

      // A prompt that is not ours is a user turn: the burst is over, and stale
      // background observations from before it must not block the next one.
      try {
        await ctx.session.hook("prompt", (event: any) => {
          const sessionID = event?.sessionID
          if (!sessionID) return
          const state = stateOf(sessionID)
          if (Date.now() < state.sendingUntil) return
          state.generation++
          state.consecutive = 0
          state.limitAtStop = undefined
          state.expectBusy = false
          state.background = 0
          state.backgroundAt = 0
          clearTimer(state)
          note(`user activity ${sessionID}: burst reset`)
        })
      } catch (error) {
        note(`prompt hook unavailable: ${messageOf(error)}`)
      }
    }

    const controller = new AbortController()
    const heartbeatMs = clampInt(ctx.options?.heartbeatMs, 200, 600_000, 15_000)

    /**
     * Safety net: session events are not emitted by every build, so an enabled
     * idle session must not depend on them. Only arms sessions with no pending
     * timer, so a long cooldown is never pushed back. It also self-heals a
     * background count that the idle hook reported but never cleared.
     */
    const sweep = async () => {
      const settings = readSettings()
      for (const sessionID of enabledIDs(settings)) {
        const state = sessions.get(sessionID)
        if (state?.timer !== undefined || state?.checking || paused(settings, sessionID)) continue
        if (state && limitReached(state, settings, sessionID)) continue
        try {
          const info = await ctx.session.get({ sessionID })
          if (!info || info.parentID) continue
          if (!owns(info)) continue
          if (isRunning(info)) {
            note(`waiting ${sessionID}: still running`)
            continue
          }
        } catch {
          continue
        }

        const current = stateOf(sessionID)
        if (!ignoresSubagents(settings, sessionID)) {
          const fresh = current.background > 0 && Date.now() - current.backgroundAt < backgroundTrustMs
          if (fresh) {
            note(`waiting ${sessionID}: ${current.background} subagent(s) running`)
            continue
          }
          if (current.background > 0) {
            note(`cleared stale subagent count for ${sessionID}`)
            current.background = 0
          }
          const child = await firstRunningChild(sessionID)
          if (child) {
            note(`waiting ${sessionID}: subagent ${child} running`)
            continue
          }
        }
        schedule(sessionID)
      }
    }

    const heartbeat = setInterval(() => void sweep(), heartbeatMs)
    ;(heartbeat as any)?.unref?.()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          debug.eventsSeen += 1
          debug.lastEventAt = new Date().toISOString()

          // Every instance sees every location's events; only the owner reacts.
          if (!ownsDirectory(event.location?.directory)) continue

          if (event.type === "session.execution.failed" || event.type === "session.step.failed" ||
              event.type === "session.retry.scheduled" || event.type === "session.compaction.failed") {
            if (event.data?.sessionID) {
              try {
                pauseForUsage(event.data.sessionID, event.data.error, event.created ?? Date.now())
              } catch (error) {
                note(`could not save usage pause: ${messageOf(error)}`)
              }
            }
            continue
          }

          if (event.type === "session.execution.succeeded") {
            if (event.data?.sessionID) {
              try {
                clearUsagePause(event.data.sessionID)
              } catch (error) {
                note(`could not clear usage pause: ${messageOf(error)}`)
              }
            }
            continue
          }

          if (event.type === "session.idle") {
            const sessionID = event.data?.sessionID
            if (!sessionID) continue
            debug.lastIdleAt = debug.lastEventAt
            schedule(sessionID)
            continue
          }

          if (event.type === "session.status") {
            const sessionID = event.data?.sessionID
            const status = event.data?.status?.type
            if (!sessionID) continue
            const state = stateOf(sessionID)

            if (status === "busy") {
              if (state.expectBusy) {
                state.expectBusy = false
              } else {
                // Real activity (user prompt, command, retry): restart the run.
                state.consecutive = 0
                state.limitAtStop = undefined
              }
              state.generation += 1
              clearTimer(state)
            } else if (status === "idle") {
              // `session.status` idle is emitted reliably even when
              // `session.idle` is not, so it is the primary trigger.
              debug.lastIdleAt = debug.lastEventAt
              schedule(sessionID)
            }
            continue
          }

          if (event.type === "session.deleted") {
            const sessionID = event.data?.sessionID
            if (sessionID) forget(sessionID)
          }
        }
        note("event stream closed")
      } catch (error) {
        if (!controller.signal.aborted) note(`event stream ended: ${messageOf(error)}`)
      }
    })()

    note(`ready (${ctx.app?.version ?? "unknown"})`)

    return () => {
      controller.abort()
      clearInterval(heartbeat)
      for (const state of sessions.values()) clearTimer(state)
      sessions.clear()
    }
  },
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
