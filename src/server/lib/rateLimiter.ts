import { Ratelimit } from '@upstash/ratelimit'
import { getRequest } from '@tanstack/react-start/server'
import type { SessionData } from './session'
import { redis } from '../db/redis/index'
import { logger } from './logger'

// Named limiter tiers. 'default' guards server functions; 'auth' is the
// stricter IP-keyed tier for /api/auth/* route handlers, which run before
// any session exists (user decision 2026-07-11: 10 req / 60 s).
const LIMITER_CONFIG = {
  default: () => Ratelimit.slidingWindow(30, '10 s'),
  auth: () => Ratelimit.slidingWindow(10, '60 s'),
  // Redeeming a role key is a guessing-attack surface (a valid code is a
  // bearer credential until claimed) — much stricter than the default tier.
  roleRedeem: () => Ratelimit.slidingWindow(5, '60 s'),
} as const

export type LimiterName = keyof typeof LIMITER_CONFIG

// Lazy per-tier instances — redis is a lazy proxy, and Workers inject env
// per-request, so nothing here may run at module-eval time.
const _limiters = new Map<LimiterName, Ratelimit>()

function getRateLimiter(name: LimiterName): Ratelimit {
  let limiter = _limiters.get(name)
  if (!limiter) {
    limiter = new Ratelimit({
      redis,
      limiter: LIMITER_CONFIG[name](),
      analytics: true,
      prefix: `@upstash/ratelimit:${name}`,
      // Give up quickly on a slow Redis; Upstash allows the request on timeout.
      timeout: 1500,
    })
    _limiters.set(name, limiter)
  }
  return limiter
}

export { identifierFor } from './rateLimiter.rules'
import { identifierFor } from './rateLimiter.rules'

/**
 * Enforce a rate limit for the current request.
 *
 * The session is a PARAMETER — this function no longer calls getSession()
 * itself (that cost a second JWE decrypt per request; the middleware chain
 * decrypts once and passes the result down). Route handlers with no session
 * context pass null and select the 'auth' tier.
 */
export async function checkRateLimit(
  session: SessionData | null,
  opts?: { limiter?: LimiterName },
) {
  const request = getRequest()
  const identifier = identifierFor(session, request ?? null)

  const limiter = getRateLimiter(opts?.limiter ?? 'default')
  let result: Awaited<ReturnType<Ratelimit['limit']>>
  try {
    result = await limiter.limit(identifier)
  } catch (error) {
    // Fail open: an unreachable/deleted Redis must not take the whole site
    // down (every server fn and the login route run through here). Losing
    // rate limiting briefly is the lesser outage; the log makes it visible.
    logger.error('rate limiter unavailable, allowing request', undefined, error instanceof Error ? error : undefined)
    return null
  }

  if (!result.success) {
    throw new Error('Rate limit exceeded. Please try again later.')
  }

  return result
}
