import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const previousConfigHome = process.env.XDG_CONFIG_HOME

type SessionEntry = { ignoreSubagents?: boolean; usagePause?: { detectedAt: number; resetAt?: number } }
type State = {
  message?: string
  cooldownMs?: number
  maxConsecutive?: number
  usageRetryMinutes?: number
  sessions?: string[] | Record<string, SessionEntry>
}

function settingsHome(settings: State) {
  const home = mkdtempSync(join(tmpdir(), "auto-continue-"))
  const dir = join(home, "opencode")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "auto-continue.json"),
    JSON.stringify({
      message: "continue",
      cooldownMs: 1000,
      maxConsecutive: 5,
      sessions: [],
      ...settings,
    }),
    "utf8",
  )
  process.env.XDG_CONFIG_HOME = home
  return home
}

function updateSettings(home: string, settings: State) {
  writeFileSync(join(home, "opencode", "auto-continue.json"), JSON.stringify(settings), "utf8")
}

function readSettingsFile(home: string): State {
  return JSON.parse(require("node:fs").readFileSync(join(home, "opencode", "auto-continue.json"), "utf8"))
}

type Harness = Awaited<ReturnType<typeof harness>>

async function harness(
  options: {
    subagents?: string[]
    running?: string[]
    children?: Record<string, string[]>
    sessionLocation?: string
    backgroundTrustMs?: number
    failedAt?: number
    lastError?: object
    promptError?: object
  } = {},
) {
  const prompts: { sessionID: string; text: string }[] = []
  const queue: any[] = []
  let wake: ((value: { value: any; done: boolean }) => void) | undefined
  let stopped = false
  let handlers: any
  let idleHook: ((event: any) => void) | undefined
  let promptHook: ((event: any) => void) | undefined

  const children = options.children ?? {}
  const running = new Set(options.running ?? [])
  const sessionLocation = options.sessionLocation ?? "/project"
  const timeOf = (sessionID: string) =>
    running.has(sessionID)
      ? { busy: new Date().toISOString(), idle: new Date(Date.now() - 60_000).toISOString() }
      : { idle: new Date().toISOString() }

  const ctx = {
    app: { version: "test" },
    options: { heartbeatMs: 300, backgroundTrustMs: options.backgroundTrustMs ?? 300 },
    location: { directory: "/project", project: { canonical: "/project" } },
    rpc: {
      async register(_definition: unknown, registered: any) {
        handlers = registered
        return { async dispose() {}, events: { async emit() {} } }
      },
    },
    event: {
      subscribe(_options: unknown) {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                if (stopped) return { value: undefined, done: true }
                if (queue.length) return { value: queue.shift(), done: false }
                return await new Promise((resolve) => {
                  wake = resolve
                })
              },
            }
          },
        }
      },
    },
    session: {
      async get({ sessionID }: { sessionID: string }) {
        const parentID = options.subagents?.includes(sessionID) ? "parent" : undefined
        return {
          id: sessionID,
          parentID,
          time: options.failedAt ? { idle: options.failedAt } : timeOf(sessionID),
          outcome: options.failedAt ? "failed" : undefined,
          location: { directory: sessionLocation },
        }
      },
      async context() {
        return { data: [{ type: "idle", outcome: "failed", error: options.lastError }] }
      },
      async list({ parentID }: { parentID?: string } = {}) {
        const ids = parentID ? (children[parentID] ?? []) : []
        return {
          data: ids.map((id) => ({
            id,
            parentID,
            time: timeOf(id),
            location: { directory: sessionLocation },
          })),
          cursor: {},
        }
      },
      async hook(name: string, callback: (event: any) => void) {
        if (name === "experimental.idle") idleHook = callback
        if (name === "prompt") promptHook = callback
        return { async dispose() {} }
      },
      async prompt(input: { sessionID: string; text: string }) {
        prompts.push(input)
        if (options.promptError) throw options.promptError
      },
    },
  }

  const plugin = (await import("../server.ts")).default
  const cleanup = await plugin.setup(ctx)

  const push = (event: any) => {
    if (wake) {
      const resolve = wake
      wake = undefined
      resolve({ value: event, done: false })
    } else {
      queue.push(event)
    }
  }

  return {
    prompts,
    push,
    rpc: {
      get: () => handlers.get({}),
      set: (input: any) => handlers.set(input),
      setSession: (sessionID: string, enabled: boolean, ignoreSubagents?: boolean) =>
        handlers.setSession({
          sessionID,
          enabled,
          ...(ignoreSubagents === undefined ? {} : { ignoreSubagents }),
        }),
    },
    idle: (sessionID = "s1") => push({ type: "session.idle", data: { sessionID } }),
    statusIdle: (sessionID = "s1") =>
      push({ type: "session.status", data: { sessionID, status: { type: "idle" } } }),
    setRunning(ids: string[]) {
      running.clear()
      for (const id of ids) running.add(id)
    },
    setChildren(next: Record<string, string[]>) {
      for (const key of Object.keys(children)) delete children[key]
      Object.assign(children, next)
    },
    fireIdleHook(background: any[] = [], sessionID = "s1") {
      idleHook?.({ sessionID, background })
    },
    /** A prompt the user typed (the server runs the prompt hook on admission). */
    userPrompt(sessionID = "s1") {
      promptHook?.({ sessionID, prompt: { text: "hi" } })
    },
    busy: (sessionID = "s1") =>
      push({ type: "session.status", data: { sessionID, status: { type: "busy" } } }),
    deleted: (sessionID = "s1") => push({ type: "session.deleted", data: { sessionID } }),
    async stop() {
      stopped = true
      wake?.({ value: undefined, done: true })
      cleanup?.()
    },
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(() => {
  process.env.XDG_CONFIG_HOME = previousConfigHome
})

describe("auto-continue engine", () => {
  test("limits cancel an armed continue and survive reload, settings changes and ignoring children", async () => {
    settingsHome({ sessions: ["s1"], usageRetryMinutes: 120 })
    const h = await harness()
    h.idle()
    const created = Date.now()
    h.push({ type: "session.execution.failed", created, data: { sessionID: "s1", error: { status: 429 } } })
    await wait(30)
    await h.rpc.setSession("s1", true, true)
    await h.rpc.set({ message: "go", cooldownMs: 1000, maxConsecutive: 5 })
    expect((await h.rpc.get()).usagePauses).toEqual([{ sessionID: "s1", retryAt: created + 7200000 }])
    await h.stop()
    const next = await harness({ children: { s1: ["child"] }, running: ["child"] })
    next.fireIdleHook([{ kind: "subagent" }])
    next.idle()
    next.userPrompt()
    await wait(1400)
    expect(next.prompts).toEqual([])
    next.push({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
    await wait(30)
    expect((await next.rpc.get()).usagePauses).toEqual([])
    next.fireIdleHook([{ kind: "subagent" }])
    await wait(1150)
    expect(next.prompts).toEqual([{ sessionID: "s1", text: "go" }])
    await next.stop()
  })

  test("provider reset overrides fallback and other chats continue", async () => {
    settingsHome({ sessions: ["s1", "s2"], usageRetryMinutes: 1 })
    const h = await harness()
    const created = Date.now()
    h.idle()
    h.push({ type: "session.step.failed", created, data: { sessionID: "s1",
      error: { type: "provider.rate-limited", retryAfterMs: 800000 } } })
    h.push({ type: "session.execution.failed", created, data: { sessionID: "s1", error: { status: 429 } } })
    h.idle()
    h.idle("s2")
    await wait(1200)
    expect(h.prompts.map(p => p.sessionID)).toEqual(["s2"])
    expect((await h.rpc.get()).usagePauses).toEqual([{ sessionID: "s1", retryAt: created + 800000 }])
    await h.stop()
  })

  test("an expired usage pause permits only one retry until a result arrives", async () => {
    settingsHome({ sessions: { s1: { usagePause: { detectedAt: Date.now() - 61000 } } }, usageRetryMinutes: 1 })
    const h = await harness()
    h.idle()
    await wait(1200)
    h.idle()
    h.statusIdle()
    await wait(1450)
    expect(h.prompts.length).toBe(1)
    expect((await h.rpc.get()).usagePauses[0].retryAt).toBeGreaterThan(Date.now() + 55000)
    await h.stop()
  })

  test("enabling after a failed turn recovers its usage pause from context", async () => {
    settingsHome({})
    const failedAt = Date.now() - 60000
    const h = await harness({ failedAt, lastError: { message: "You've hit your usage limit." } })
    await h.rpc.setSession("s1", true)
    await wait(1300)
    expect(h.prompts).toEqual([])
    expect((await h.rpc.get()).usagePauses).toEqual([{ sessionID: "s1", retryAt: failedAt + 900000 }])
    await h.stop()
  })

  test("direct quota rejection does not trigger another heartbeat prompt", async () => {
    settingsHome({ sessions: ["s1"] })
    const h = await harness({ promptError: { code: "insufficient_quota" } })
    h.idle()
    await wait(2600)
    expect(h.prompts.length).toBe(1)
    expect((await h.rpc.get()).usagePauses).toHaveLength(1)
    await h.stop()
  })

  test("does nothing when no session is enabled", async () => {
    settingsHome({})
    const h = await harness()
    h.idle()
    await wait(1200)
    expect(h.prompts.length).toBe(0)
    await h.stop()
  })

  test("continues only the enabled session", async () => {
    settingsHome({ message: "keep going", sessions: ["s1"] })
    const h = await harness()
    h.idle("s1")
    h.idle("s2")
    await wait(1200)
    expect(h.prompts).toEqual([{ sessionID: "s1", text: "keep going" }])
    await h.stop()
  })

  test("enabling one session does not enable another", async () => {
    const home = settingsHome({})
    const h = await harness()
    await h.rpc.setSession("s2", true)
    h.idle("s1")
    h.idle("s2")
    await wait(1200)
    expect(h.prompts.map((p) => p.sessionID)).toEqual(["s2"])
    expect(Object.keys(readSettingsFile(home).sessions as Record<string, SessionEntry>)).toEqual(["s2"])
    await h.stop()
  })

  test("stops at the consecutive limit", async () => {
    settingsHome({ message: "go", maxConsecutive: 2, sessions: ["s1"] })
    const h = await harness()
    for (let index = 0; index < 3; index += 1) {
      h.idle()
      await wait(1150)
      h.busy() // our own prompt made the session busy
      await wait(20)
    }
    expect(h.prompts.length).toBe(2)
    await h.stop()
  })

  test("user activity resets the consecutive counter", async () => {
    settingsHome({ message: "go", maxConsecutive: 1, sessions: ["s1"] })
    const h = await harness()
    h.idle()
    await wait(1150)
    h.busy() // activity from our own prompt
    await wait(20)
    expect(h.prompts.length).toBe(1)

    h.idle()
    await wait(1150)
    expect(h.prompts.length).toBe(1) // limit reached

    h.busy() // a real user step
    await wait(20)
    h.idle()
    await wait(1150)
    expect(h.prompts.length).toBe(2)
    await h.stop()
  })

  test("a newer idle cancels the pending continue", async () => {
    settingsHome({ sessions: ["s1"] })
    const h = await harness()
    h.idle()
    await wait(400)
    h.idle()
    await wait(700)
    expect(h.prompts.length).toBe(0) // first timer was replaced
    await wait(500)
    expect(h.prompts.length).toBe(1)
    await h.stop()
  })

  test("never continues a subagent session", async () => {
    settingsHome({ sessions: ["s1"] })
    const h = await harness({ subagents: ["s1"] })
    h.idle()
    await wait(1200)
    expect(h.prompts.length).toBe(0)
    await h.stop()
  })

  test("disabling a session at runtime stops it", async () => {
    const home = settingsHome({ sessions: ["s1"] })
    const h = await harness()
    h.idle()
    await wait(1150)
    expect(h.prompts.length).toBe(1)

    updateSettings(home, { message: "go", cooldownMs: 1000, maxConsecutive: 5, sessions: [] })
    h.busy()
    await wait(20)
    h.idle()
    await wait(1150)
    expect(h.prompts.length).toBe(1)
    await h.stop()
  })

  test("RPC exposes per-session state and shared defaults", async () => {
    const home = settingsHome({})
    const h = await harness()

    const initial = await h.rpc.get()
    expect(initial.message).toBe("continue")
    expect(initial.cooldownMs).toBe(1000)
    expect(initial.maxConsecutive).toBe(5)
    expect(initial.sessions).toEqual([])
    expect(initial.debug.eventsSeen).toBe(0)

    await h.rpc.setSession("s1", true)
    await h.rpc.setSession("s9", true)
    await h.rpc.setSession("s9", false)
    expect((await h.rpc.get()).sessions).toEqual(["s1"])

    await h.rpc.set({ message: "carry on", cooldownMs: 3000, maxConsecutive: 2 })
    const saved = await h.rpc.get()
    expect(saved.message).toBe("carry on")
    expect(saved.cooldownMs).toBe(3000)
    expect(saved.maxConsecutive).toBe(2)
    expect(saved.sessions).toEqual(["s1"])
    expect(Object.keys(readSettingsFile(home).sessions as Record<string, SessionEntry>)).toEqual([
      "s1",
    ])
    await h.stop()
  })

  test("enabling an idle session continues without waiting for a new turn", async () => {
    settingsHome({})
    const h = await harness()
    await h.rpc.setSession("s1", true)
    await wait(1150)
    expect(h.prompts).toEqual([{ sessionID: "s1", text: "continue" }])
    await h.stop()
  })

  test("enabling a running session waits instead of injecting", async () => {
    settingsHome({})
    const h = await harness({ running: ["s1"] })
    await h.rpc.setSession("s1", true)
    await wait(1150)
    expect(h.prompts.length).toBe(0)
    await h.stop()
  })

  test("waits for a running subagent before continuing", async () => {
    settingsHome({ sessions: ["s1"] })
    const h = await harness({ children: { s1: ["sub1"] }, running: ["sub1"] })

    await h.rpc.setSession("s1", true)
    await wait(1400)
    expect(h.prompts.length).toBe(0)

    h.setRunning([]) // the subagent finished
    await wait(1500) // sweep arms, then the cooldown elapses
    expect(h.prompts).toEqual([{ sessionID: "s1", text: "continue" }])
    await h.stop()
  })

  test("re-checks subagents right before sending", async () => {
    settingsHome({ sessions: ["s1"] })
    const h = await harness()

    await h.rpc.setSession("s1", true) // idle, no children -> arms
    await wait(400)
    h.setChildren({ s1: ["sub1"] })
    h.setRunning(["sub1"]) // a subagent starts during the cooldown
    await wait(900)
    expect(h.prompts.length).toBe(0)
    await h.stop()
  })

  test("ignores a session owned by another location", async () => {
    settingsHome({ sessions: ["s1"] })
    const h = await harness({ sessionLocation: "/elsewhere" })

    await h.rpc.setSession("s1", true)
    await wait(1400)
    expect(h.prompts.length).toBe(0)
    await h.stop()
  })

  test("experimental.idle waits for the subagents it reports", async () => {
    settingsHome({ sessions: ["s1"] })
    const h = await harness({ children: { s1: ["sub1"] }, backgroundTrustMs: 5000 })

    h.fireIdleHook([{ kind: "subagent", childSessionID: "sub1" }])
    await wait(1400)
    expect(h.prompts.length).toBe(0) // background work still listed

    h.fireIdleHook([]) // the server re-runs the hook when the subagent finishes
    await wait(1400)
    expect(h.prompts).toEqual([{ sessionID: "s1", text: "continue" }])
    await h.stop()
  })

  test("session.status idle is a trigger too", async () => {
    settingsHome({ sessions: ["s1"] })
    const h = await harness()
    h.statusIdle("s1")
    await wait(1150)
    expect(h.prompts.map((p) => p.sessionID)).toEqual(["s1"])
    await h.stop()
  })

  test("sweeps an enabled idle session with no events at all", async () => {
    settingsHome({ sessions: ["s1"] })
    const h = await harness()
    // No idle/status events: only the server-side sweep can arm this.
    await wait(1400)
    expect(h.prompts.length).toBeGreaterThanOrEqual(1)
    expect(h.prompts[0].sessionID).toBe("s1")
    await h.stop()
  })

  test("one user message restarts a capped burst", async () => {
    settingsHome({ message: "go", maxConsecutive: 1, sessions: ["s1"] })
    const h = await harness()
    h.idle()
    await wait(1150)
    expect(h.prompts.length).toBe(1)

    h.busy() // our own prompt made the session busy
    await wait(20)
    h.idle()
    await wait(1150)
    expect(h.prompts.length).toBe(1) // capped

    await wait(2200) // outside the self-send grace window
    h.userPrompt() // the user typed a message
    h.idle()
    await wait(1150)
    expect(h.prompts.length).toBe(2)
    await h.stop()
  }, 15_000)

  test("raising the limit resumes a capped session", async () => {
    const home = settingsHome({ message: "go", maxConsecutive: 1, sessions: ["s1"] })
    const h = await harness()
    h.idle()
    await wait(1150)
    expect(h.prompts.length).toBe(1)

    h.busy()
    await wait(20)
    h.idle()
    await wait(1150)
    expect(h.prompts.length).toBe(1) // capped

    updateSettings(home, { message: "go", cooldownMs: 1000, maxConsecutive: 3, sessions: ["s1"] })
    await wait(1600)
    expect(h.prompts.length).toBe(2)
    await h.stop()
  })

  test("clears a stale subagent count instead of blocking forever", async () => {
    settingsHome({ sessions: ["s1"] })
    const h = await harness()

    h.fireIdleHook([{ kind: "subagent", childSessionID: "sub1" }])
    await wait(150)
    expect(h.prompts.length).toBe(0) // trusted for backgroundTrustMs

    // The hook never fires again and no child is actually running.
    await wait(1600)
    expect(h.prompts.length).toBeGreaterThanOrEqual(1)
    await h.stop()
  })

  test("per-chat ignoreSubagents skips the subagent gate", async () => {
    settingsHome({ sessions: { s1: { ignoreSubagents: true } } })
    const h = await harness({ children: { s1: ["sub1"] }, running: ["sub1"] })
    h.idle()
    await wait(1150)
    expect(h.prompts).toEqual([{ sessionID: "s1", text: "continue" }])
    await h.stop()
  })

  test("ignoreSubagents round-trips through the RPC", async () => {
    settingsHome({})
    const h = await harness()

    await h.rpc.setSession("s1", true)
    expect((await h.rpc.get()).ignoreSubagents).toEqual([])

    await h.rpc.setSession("s1", true, true)
    const on = await h.rpc.get()
    expect(on.sessions).toEqual(["s1"])
    expect(on.ignoreSubagents).toEqual(["s1"])

    await h.rpc.setSession("s1", true, false)
    expect((await h.rpc.get()).ignoreSubagents).toEqual([])
    await h.stop()
  })

  test("accepts large consecutive limits", async () => {
    settingsHome({ maxConsecutive: 50_000, sessions: [] })
    const h = await harness()

    expect((await h.rpc.get()).maxConsecutive).toBe(50_000)

    await h.rpc.set({ message: "continue", cooldownMs: 1000, maxConsecutive: 100_000 })
    expect((await h.rpc.get()).maxConsecutive).toBe(100_000)

    await h.rpc.set({ message: "continue", cooldownMs: 1000, maxConsecutive: 5_000_000 })
    expect((await h.rpc.get()).maxConsecutive).toBe(100_000) // clamped, not rejected
    await h.stop()
  })

  test("deleting a session drops its activation", async () => {
    const home = settingsHome({ sessions: ["s1"] })
    const h = await harness()
    h.deleted("s1")
    await wait(60)
    expect(Object.keys(readSettingsFile(home).sessions as Record<string, SessionEntry>)).toEqual([])
    await h.stop()
  })
})
