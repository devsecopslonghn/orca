import { afterEach, expect, it, vi } from 'vitest'
import { CodexQuotaCoordinator, type CodexQuotaSettings } from './codex-quota-coordinator'
import type { CodexManagedAccount } from '../../../shared/agent-accounts/managed-account-types'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'

const NOW = 1_800_000_000_000
let coordinator: CodexQuotaCoordinator | undefined
afterEach(() => {
  coordinator?.stop()
  vi.useRealTimers()
})
const account = (id: string): CodexManagedAccount => ({
  id,
  email: id,
  managedHomePath: `/homes/${id}`,
  providerAccountId: id,
  workspaceAccountId: id,
  workspaceLabel: 'Team',
  createdAt: NOW,
  updatedAt: NOW,
  lastAuthenticatedAt: NOW
})
const reading = (reset: number): ProviderRateLimits => ({
  provider: 'codex',
  status: 'ok',
  error: null,
  updatedAt: Date.now(),
  session: { usedPercent: 0, resetsAt: reset, windowMinutes: 300, resetDescription: null },
  weekly: null
})

it('polls with no tasks or clients, wakes at a provider reset, respects pause and stops cleanly', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  const settings: CodexQuotaSettings = {
    automaticAccountSwitching: true,
    codexManagedAccounts: [
      account('a'),
      account('paused'),
      { ...account('wsl'), managedHomeRuntime: 'wsl' }
    ],
    pausedAccounts: { codex: ['paused'] },
    providerAccountOrder: { codex: ['a', 'paused', 'wsl'] }
  }
  const readings = new Map<string, ProviderRateLimits>()
  const visits: string[] = []
  coordinator = new CodexQuotaCoordinator({
    settings: () => settings,
    reading: (id) => readings.get(id) ?? null,
    fetch: async (a) => {
      visits.push(a.id)
      return reading(NOW + 30_000)
    },
    apply: (a, r) => {
      readings.set(a.id, r)
    }
  })
  coordinator.start()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(visits).toEqual(['a'])
  expect(coordinator.status()).toMatchObject({
    enabled: true,
    running: false,
    nextScanAt: NOW + 45_000,
    accounts: 1
  })
  await vi.advanceTimersByTimeAsync(44_000)
  expect(visits).toEqual(['a', 'a'])
  coordinator.stop()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(visits).toHaveLength(2)
  expect(coordinator.status().nextScanAt).toBeNull()
})

it('shares an in-flight scan and discards a paused, replaced or stopped account result', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  let settings: CodexQuotaSettings = {
    automaticAccountSwitching: true,
    codexManagedAccounts: [account('a')]
  }
  const pending = Promise.withResolvers<ProviderRateLimits>()
  let calls = 0
  const applied: ProviderRateLimits[] = []
  coordinator = new CodexQuotaCoordinator({
    settings: () => settings,
    reading: () => null,
    fetch: () => {
      calls++
      return pending.promise
    },
    apply: (_a, r) => {
      applied.push(r)
    }
  })
  coordinator.start()
  const first = coordinator.scan()
  expect(coordinator.scan()).toBe(first)
  expect(calls).toBe(1)
  settings = { ...settings, pausedAccounts: { codex: ['a'] } }
  pending.resolve(reading(NOW + 60_000))
  await first
  expect(applied).toEqual([])
  settings = { ...settings, pausedAccounts: { codex: [] } }
  const next = Promise.withResolvers<ProviderRateLimits>()
  const second = new CodexQuotaCoordinator({
    settings: () => settings,
    reading: () => null,
    fetch: () => next.promise,
    apply: (_a, r) => applied.push(r)
  })
  second.start()
  const pass = second.scan()
  second.stop()
  next.resolve(reading(NOW + 60_000))
  await pass
  expect(applied).toEqual([])
})

it('advances past a stalled account instead of starving later accounts after the scan deadline', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  const settings: CodexQuotaSettings = {
    automaticAccountSwitching: true,
    codexManagedAccounts: ['a', 'b', 'c'].map(account)
  }
  const visits: string[] = []
  coordinator = new CodexQuotaCoordinator({
    settings: () => settings,
    reading: () => null,
    fetch: async (a, signal) => {
      visits.push(a.id)
      if (a.id === 'a') {
        return new Promise<ProviderRateLimits | null>((resolve) =>
          signal.addEventListener('abort', () => resolve(null), { once: true })
        )
      }
      return reading(NOW + 3_600_000)
    },
    apply: () => {}
  })
  coordinator.start()
  const first = coordinator.scan()
  await vi.advanceTimersByTimeAsync(45_000)
  await first
  expect(visits).toEqual(['a'])
  const second = coordinator.scan()
  await vi.advanceTimersByTimeAsync(0)
  expect(visits.slice(1, 3)).toEqual(['b', 'c'])
  coordinator.stop()
  await second
})
