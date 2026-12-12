import type { AccountUsageObservations } from '../agent-usage/rate-limits/account-usage-observations'
import { getObservedAccountUsage } from '../agent-usage/rate-limits/account-usage-observations'
import type { ProviderRateLimits } from '../agent-usage/rate-limits/rate-limit-types'
import {
  rateLimitShowsRoom,
  rateLimitSpentUntil
} from '../agent-usage/rate-limits/rate-limit-spent-windows'

export const CODEX_QUOTA_SNAPSHOT_MAX_AGE_MS = 120_000

export function codexQuotaReadingIsFresh(reading: ProviderRateLimits | null, now: number): boolean {
  return (
    reading?.status === 'ok' &&
    reading.updatedAt <= now + 5_000 &&
    now - reading.updatedAt <= CODEX_QUOTA_SNAPSHOT_MAX_AGE_MS &&
    ![reading.session, reading.weekly, reading.monthly].some(
      (window) => typeof window?.resetsAt === 'number' && window.resetsAt <= now
    )
  )
}

/** Unknown or exhausted readings never outrank confirmed room; saved order breaks equal resets. */
export function orderCodexAccountsByReset<T extends { id: string }>(
  ordered: readonly T[],
  observations: AccountUsageObservations<ProviderRateLimits> | undefined,
  now: number,
  currentId?: string | null
): T[] {
  const reset = (id: string): number => {
    const reading =
      observations &&
      getObservedAccountUsage(observations, { accountId: id, runtime: 'host', wslDistro: null })
    const at = reading?.session?.resetsAt
    return reading &&
      codexQuotaReadingIsFresh(reading, now) &&
      rateLimitShowsRoom(reading) &&
      typeof at === 'number' &&
      Number.isFinite(at) &&
      at > now
      ? at
      : Infinity
  }
  return ordered
    .filter((account) => account.id !== currentId)
    .map((account, index) => ({ account, index, reset: reset(account.id) }))
    .sort((a, b) => a.reset - b.reset || a.index - b.index)
    .map((x) => x.account)
}

/** Only observed window rollover can release a future failure hold; fresh room alone cannot. */
export function reconcileCodexQuotaCooldown(
  before: ProviderRateLimits | null,
  fresh: ProviderRateLimits,
  cooldown: number | undefined,
  now: number
): number | undefined {
  if (!codexQuotaReadingIsFresh(fresh, now)) {
    return cooldown
  }
  const spent = rateLimitSpentUntil(fresh)
  if (typeof spent === 'number' && spent > now) {
    return spent
  }
  if (!rateLimitShowsRoom(fresh)) {
    return cooldown
  }
  const previousReset = before?.status === 'ok' ? rateLimitSpentUntil(before) : undefined
  if (
    cooldown !== undefined &&
    (cooldown <= now ||
      (typeof previousReset === 'number' &&
        previousReset + 15_000 <= now &&
        fresh.updatedAt > previousReset &&
        fresh.updatedAt > (before?.updatedAt ?? 0)))
  ) {
    return undefined
  }
  return cooldown
}
