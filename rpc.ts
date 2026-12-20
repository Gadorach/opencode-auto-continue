/**
 * RPC contract shared by the server part and the Desktop GUI part.
 *
 * Activation is per session: `sessions` lists the session IDs that are
 * currently allowed to auto-continue. There is no global on/off switch.
 *
 * It is a plain object (what `Rpc.define` returns) so the server part needs no
 * runtime dependency on `@opencode/plugin`; the host owns that module.
 */

const defaultsSchema = {
  type: "object",
  properties: {
    message: { type: "string" },
    cooldownMs: { type: "integer" },
    maxConsecutive: { type: "integer" },
    usageRetryMinutes: { type: "integer" },
  },
  required: ["message", "cooldownMs", "maxConsecutive"],
  additionalProperties: false,
} as const

const debugSchema = {
  type: "object",
  properties: {
    eventsSeen: { type: "integer" },
    lastEventAt: { type: "string" },
    lastIdleAt: { type: "string" },
    lastSentAt: { type: "string" },
    lastAction: { type: "string" },
  },
  required: ["eventsSeen", "lastEventAt", "lastIdleAt", "lastSentAt", "lastAction"],
  additionalProperties: false,
} as const

const stateSchema = {
  type: "object",
  properties: {
    message: { type: "string" },
    cooldownMs: { type: "integer" },
    maxConsecutive: { type: "integer" },
    usageRetryMinutes: { type: "integer" },
    usagePauses: {
      type: "array",
      items: {
        type: "object",
        properties: { sessionID: { type: "string" }, retryAt: { type: "integer" } },
        required: ["sessionID", "retryAt"],
        additionalProperties: false,
      },
    },
    sessions: { type: "array", items: { type: "string" } },
    ignoreSubagents: { type: "array", items: { type: "string" } },
    debug: debugSchema,
  },
  required: ["message", "cooldownMs", "maxConsecutive", "usageRetryMinutes", "usagePauses", "sessions", "ignoreSubagents", "debug"],
  additionalProperties: false,
} as const

const emptySchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const

const sessionSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    enabled: { type: "boolean" },
    /** When set, enables/disables the per-chat subagent gate override. */
    ignoreSubagents: { type: "boolean" },
  },
  required: ["sessionID", "enabled"],
  additionalProperties: false,
} as const

export const AutoContinueRpc = {
  id: "auto-continue.settings",
  methods: {
    // Both input and output must be present: the RPC runtime inspects every
    // method's schemas and throws when one is missing. Call `get({})` - the
    // client omits the body for a no-argument call, which fails validation.
    get: { input: emptySchema, output: stateSchema },
    // Shared defaults. Sessions are untouched.
    set: { input: defaultsSchema, output: stateSchema },
    // Enable or disable one session.
    setSession: { input: sessionSchema, output: stateSchema },
  },
  events: {},
}

export type AutoContinueDefaults = {
  message: string
  cooldownMs: number
  maxConsecutive: number
  usageRetryMinutes: number
}

export type AutoContinueDebug = {
  eventsSeen: number
  lastEventAt: string
  lastIdleAt: string
  lastSentAt: string
  lastAction: string
}

export type AutoContinueState = AutoContinueDefaults & {
  usagePauses: { sessionID: string; retryAt: number }[]
  /** Session IDs currently allowed to auto-continue. */
  sessions: string[]
  /** Session IDs that continue even while their subagents run. */
  ignoreSubagents: string[]
  debug: AutoContinueDebug
}
