import { expect, mock, test } from "bun:test"
import { AutoContinueRpc } from "../rpc"

// Desktop supplies these modules at load time. Keep handlers callable in the test.
mock.module("@opencode/plugin", () => ({ default: { defineWindow: (setup: Function) => setup } }))
mock.module("@opencode/ui", () => ({
  default: {
    button: (props: any) => props,
    field: (props: any) => props,
    settingsRow: (props: any, control: any) => ({ ...props, control }),
    settingsList: (_: any, rows: any[]) => rows,
    col: (_: any, nodes: any[]) => nodes,
    row: (_: any, nodes: any[]) => nodes,
    text: (value: string) => value,
  },
}))
const { default: setup } = await import("../gui/init")

async function desktop() {
  const chat = { id: "s1", directory: "C:\\work" }
  const state = {
    message: "continue", cooldownMs: 10000, maxConsecutive: 1000, usageRetryMinutes: 15,
    usagePauses: [] as { sessionID: string; retryAt: number }[],
    sessions: [] as string[], ignoreSubagents: [] as string[], debug: { eventsSeen: 10 },
  }
  const calls: any[] = []
  const commands: Record<string, any> = {}
  let pill: any
  let settings: any
  let tick: any
  let fail = false
  const signal = { Connect() {} }
  const services = {
    Sessions: { Get: (id: string) => id === "child" ? { parentId: "s1" } : chat, Routed: () => chat, RoutedChanged: signal },
    Server: {
      IsLocal: () => true,
      Connected: signal,
      async RpcAsync(id: string, method: string, input: any, options: any) {
        calls.push({ id, method, input, options })
        if (fail) return { ok: false, error: "Offline" }
        if (method === "setSession") {
          state.sessions = state.sessions.filter(id => id !== input.sessionID)
          if (input.enabled) state.sessions.push(input.sessionID)
          state.ignoreSubagents = input.ignoreSubagents ? [input.sessionID] : []
        }
        if (method === "set") Object.assign(state, input)
        return { ok: true, json: { output: structuredClone(state) } }
      },
    },
    Toast: { Error() {}, Success() {} },
    Layout: { OpenSettings: (id: string) => id },
  }
  const original = globalThis.setInterval
  try {
    globalThis.setInterval = ((callback: Function) => { tick = callback }) as any
    setup({
      GetService: (name: keyof typeof services) => services[name],
      AddCommand: (spec: any) => { commands[spec.id] = spec },
      AddComposerPill: (spec: any) => { pill = spec },
      AddSettingsPage: (spec: any) => { settings = spec },
      CreateSignal: () => ({ Version: () => 0, Fire() {} }),
      CreateEditor() {
        let text = ""
        return { Text: () => text, SetText: (value: string) => { text = value }, Version: () => 0 }
      },
    })
  } finally {
    globalThis.setInterval = original
  }
  await tick()
  return {
    calls, commands, tick, state,
    offline: () => { fail = true },
    show: (sessionId = chat.id) => pill.show({ sessionId, directory: chat.directory }),
    render: () => settings.render({ Memo: (_: string, v: string, fn: Function) => fn(), Handler: (fn: Function) => fn }),
  }
}

test("composer targets only its chat and palette toggles the routed session", async () => {
  const { calls, commands, show } = await desktop()
  expect(calls[0]).toMatchObject({ id: AutoContinueRpc.id, method: "get", input: {} })
  expect(show("child")).toBeUndefined()
  expect(show().label).toBe("Auto continue off")
  await show().rows[0].run()
  expect(calls.at(-1)).toMatchObject({
    method: "setSession", input: { sessionID: "s1", enabled: true }, options: { directory: "C:\\work" },
  })
  expect(show().label).toBe("Auto continue on")
  expect(show("s2").label).toBe("Auto continue off")
  await show().rows[1].run()
  expect(calls.at(-1).input.ignoreSubagents).toBe(true)
  await commands["toggle-session"].run()
  expect(show().label).toBe("Auto continue off")
  expect(commands.settings.run()).toBe("auto-continue")
})

test("settings preserve edits during refresh, save milliseconds and turn off all chats", async () => {
  const { render, calls, tick, state } = await desktop()
  const [, fields, buttons] = render()
  expect(fields[2].control.editor.Text()).toBe("1000")
  fields[1].control.editor.SetText("1.5")
  state.sessions = ["s1", "s2"]
  await tick()
  await buttons[0].onPress()
  expect(calls.at(-1).input).toEqual({ message: "continue", cooldownMs: 1500, maxConsecutive: 1000, usageRetryMinutes: 15 })
  await render()[3][0].control.onPress()
  expect(state.sessions).toEqual([])
})

test("usage retry intervals accept minutes, hours or days and reject unsafe values", async () => {
  const { render, calls } = await desktop()
  const [, fields, buttons] = render()
  const editor = fields[3].control.editor
  expect(editor.Text()).toBe("15m")
  for (const [input, minutes] of [["7m", 7], ["3h", 180], ["2d", 2880]]) {
    editor.SetText(input)
    await buttons[0].onPress()
    expect(calls.at(-1).input.usageRetryMinutes).toBe(minutes)
  }
  const count = calls.length
  for (const invalid of ["0m", "1s", "366d", "-1", ""]) {
    editor.SetText(invalid)
    await buttons[0].onPress()
  }
  expect(calls.length).toBe(count)
})

test("a usage pause remains visible with ignore subagents enabled", async () => {
  const { state, show, tick } = await desktop()
  await show().rows[1].run()
  expect(state.ignoreSubagents).toEqual(["s1"])
  state.usagePauses = [{ sessionID: "s1", retryAt: Date.UTC(2031, 0, 1) }]
  await tick()
  expect(show().label).toBe("Auto continue paused")
  expect(show().rows[1].label).toBe("Wait for subagents again")
  expect(show().rows[2].detail).toBe("2031-01-01 00:00 UTC")
  expect(show("s2").label).toBe("Auto continue off")
})

test("failed writes show the connection error instead of reporting success", async () => {
  const { show, offline, render } = await desktop()
  offline()
  await show().rows[0].run()
  expect(show().label).toBe("Auto continue unavailable")
  expect(render()[0]).toContain("Offline")
})
