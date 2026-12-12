import { expect, it } from 'vitest'
import type { ProviderRateLimits } from '../agent-usage/rate-limits/rate-limit-types'
import { indexAccountUsageObservations } from '../agent-usage/rate-limits/account-usage-observations'
import {
  orderCodexAccountsByReset,
  reconcileCodexQuotaCooldown,
  codexQuotaReadingIsFresh
} from './codex-quota-order'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000
function reading(id: string, used: number, resetsAt: number, updatedAt = NOW): ProviderRateLimits {
  return {
    provider: 'codex',
    status: 'ok',
    error: null,
    updatedAt,
    session: { usedPercent: used, resetsAt, windowMinutes: 300, resetDescription: null },
    weekly: null,
    usageMetadata: { readingAccount: { accountId: id, runtime: 'host', wslDistro: null } }
  }
}

it('requires revalidation when a newly fetched response still describes an expired quota window', () => {
  expect(codexQuotaReadingIsFresh(reading('a', 100, NOW - 1), NOW)).toBe(false)
  expect(codexQuotaReadingIsFresh(reading('a', 0, NOW - 1), NOW)).toBe(false)
  expect(codexQuotaReadingIsFresh(reading('a', 0, NOW + HOUR), NOW)).toBe(true)
})

it('prioritizes usable near-reset quota over manual order, with stable ties and stale readings last', () => {
  const ids = ['late', 'near-b', 'spent', 'unknown', 'near-a', 'stale', 'weekly-spent']
  const weeklySpent = {
    ...reading('weekly-spent', 0, NOW + 1_000),
    weekly: {
      usedPercent: 100,
      resetsAt: NOW + 7 * 24 * HOUR,
      windowMinutes: 10080,
      resetDescription: null
    }
  }
  const rows = [
    reading('late', 1, NOW + 3 * HOUR),
    reading('near-b', 70, NOW + HOUR),
    reading('near-a', 1, NOW + HOUR),
    reading('spent', 100, NOW + 100),
    reading('stale', 0, NOW + 500, NOW - HOUR),
    weeklySpent
  ]
  const observations = indexAccountUsageObservations(
    null,
    rows.map((r) => ({ accountId: r.usageMetadata!.readingAccount!.accountId!, rateLimits: r }))
  )
  const result = orderCodexAccountsByReset(
    ids.map((id) => ({ id })),
    observations,
    NOW
  )
  expect(result.map((x) => x.id)).toEqual([
    'near-b',
    'near-a',
    'late',
    'spent',
    'unknown',
    'stale',
    'weekly-spent'
  ])
  expect(orderCodexAccountsByReset(result, observations, NOW, 'near-b')[0]!.id).toBe('near-a')
  expect(ids[0]).toBe('late')
})

it('reconciles provider reset dates, but never releases a future task failure just because quota looks available', () => {
  const spent = reading('a', 100, NOW + HOUR)
  expect(reconcileCodexQuotaCooldown(null, spent, NOW + 5 * HOUR, NOW)).toBe(NOW + HOUR)
  const weekly = {
    ...spent,
    weekly: {
      usedPercent: 100,
      resetsAt: NOW + 7 * 24 * HOUR,
      windowMinutes: 10080,
      resetDescription: null
    }
  }
  expect(reconcileCodexQuotaCooldown(null, weekly, NOW + HOUR, NOW)).toBe(NOW + 7 * 24 * HOUR)
  const room = reading('a', 0, NOW + 5 * HOUR)
  expect(reconcileCodexQuotaCooldown(null, room, NOW + HOUR, NOW)).toBe(NOW + HOUR)
  const prior = reading('a', 100, NOW - 20_000, NOW - 30_000)
  expect(reconcileCodexQuotaCooldown(prior, room, NOW + HOUR, NOW)).toBeUndefined()
  expect(reconcileCodexQuotaCooldown(null, room, NOW - 1, NOW)).toBeUndefined()
  expect(reconcileCodexQuotaCooldown(prior, { ...room, status: 'error' }, NOW + HOUR, NOW)).toBe(
    NOW + HOUR
  )
  expect(
    reconcileCodexQuotaCooldown(prior, { ...room, updatedAt: NOW - HOUR }, NOW + HOUR, NOW)
  ).toBe(NOW + HOUR)
})
