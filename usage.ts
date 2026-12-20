/** Only provider failures are inspected. Never match text in an ordinary chat message. */
export type UsagePause = { detectedAt: number; resetAt?: number }

export function retryAt(pause: UsagePause, minutes: number) {
  return pause.resetAt ?? pause.detectedAt + minutes * 60_000
}

function timestamp(value: unknown) {
  const n = Number(value)
  if (n > 0) return n < 1e12 ? n * 1000 : n
  return typeof value === "string" ? Date.parse(value) : NaN
}

function delayInMessage(message: string) {
  const match = /(?:try again|retry|resets?) (?:in |after )?((?:\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])\b[ ,]*)+)/i.exec(message)
  if (!match) return 0
  const units: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 }
  let seconds = 0
  for (const part of match[1].toLowerCase().matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/g)) {
    seconds += Number(part[1]) * units[part[2]]
  }
  return seconds * 1000
}

export function usagePause(error: any, detectedAt: number): UsagePause | undefined {
  if (!error) return
  let body = error.response?.body ?? error.responseBody
  if (typeof body === "string") {
    try { body = JSON.parse(body) } catch { /* Some providers return plain text. */ }
  }
  const detail = body?.error ?? body ?? error.error
  const message = [error.type, error.code, error.message, detail?.type, detail?.code,
    detail?.message, typeof detail === "string" ? detail : "", typeof error === "string" ? error : ""]
    .filter(Boolean).join(" ").replace(/[_-]/g, " ")
  if (Number(error.status ?? error.statusCode ?? error.response?.status) !== 429 &&
    !/\b(?:429|too many requests|rate limit(?:ed|ing)?|usage limit|usage cap|insufficient quota|resource exhausted|insufficient credits?|out of credits?|(?:quota|budget|spending limit|credit limit) (?:has been )?(?:reached|exceeded|exhausted)|(?:exceeded|exhausted|reached|hit) (?:your |the |current |monthly |daily )*(?:quota|budget|spending limit|credit limit))\b/i.test(message)) return

  const hints = [
    timestamp(detail?.resets_at ?? detail?.reset_at ?? detail?.resetsAt ?? detail?.resetAt),
    timestamp(error.resetsAt ?? error.resetAt ?? error.resets_at),
    detectedAt + Number(detail?.resets_in_seconds ?? detail?.retry_after) * 1000,
    detectedAt + Number(error.retryAfterMs ?? detail?.retryAfterMs),
    detectedAt + delayInMessage(message),
  ]
  const resetAt = Math.max(...hints.filter(n => n > detectedAt && n <= 8.64e15))
  return Number.isFinite(resetAt) ? { detectedAt, resetAt: Math.ceil(resetAt) } : { detectedAt }
}
