import { expect, test } from "bun:test"
import { retryAt, usagePause } from "../usage"

const now = Date.UTC(2030, 0, 1)

test("handles OpenAI structured reset times and HTTP retry delays", () => {
  const body = JSON.stringify({ error: { type: "usage_limit_reached", resets_at: now / 1000 + 7200 } })
  expect(usagePause({ response: { body }, retryAfterMs: 5000 }, now)?.resetAt).toBe(now + 7200000)
  expect(usagePause({ status: 429, retryAfterMs: 2000 }, now)?.resetAt).toBe(now + 2000)
  expect(usagePause({ type: "provider.rate-limited", message: "Retry in 1 hour 20 minutes." }, now)?.resetAt)
    .toBe(now + 4800000)
})

test("recognizes quota failures without confusing unrelated errors for usage limits", () => {
  for (const message of ["Usage limit reached", "Quota exceeded", "insufficient_quota", "Too many requests",
    "You exceeded your current quota", "RESOURCE_EXHAUSTED", "budget exceeded"]) {
    expect(retryAt(usagePause({ message }, now)!, 1440)).toBe(now + 86400000)
  }
  for (const message of ["Context length limit exceeded", "Unauthorized", "Invalid model", "Invalid input"]) {
    expect(usagePause({ message }, now)).toBeUndefined()
  }
})
