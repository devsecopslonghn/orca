import { afterEach, expect, it, vi } from 'vitest'
import { RateLimitService } from './rate-limit-service'
import { fetchBackendUsage } from '../providers/codex/codex-app-server-spawn'
import type { CodexQuotaSettings } from './codex-quota-coordinator'

vi.mock('../providers/codex/codex-app-server-spawn', () => ({ fetchBackendUsage: vi.fn() }))
vi.mock('../providers/grok/grok-auth', () => ({
  readGrokAuthSession: () => ({ status: 'missing' })
}))
vi.mock('../../minimax/minimax-cookie-store', () => ({
  hasMiniMaxSessionCookie: async () => false
}))
vi.mock('../../minimax/minimax-api-key-store', () => ({ hasMiniMaxApiKey: async () => false }))
vi.mock('../../zcode/zcode-plan-api-key-store', () => ({ hasZcodePlanApiKey: async () => false }))

const NOW = 1_800_000_000_000
let service: RateLimitService | undefined
afterEach(() => {
  service?.stop()
  vi.useRealTimers()
  vi.mocked(fetchBackendUsage).mockReset()
})

it('publishes account-attributed quota and normalizes cooldowns without a task, viewer or CLI probe', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  let settings: CodexQuotaSettings = {
    automaticAccountSwitching: true,
    activeCodexManagedAccountId: 'near',
    codexManagedAccounts: ['late', 'near'].map((id) => ({
      id,
      email: id,
      managedHomePath: `/homes/${id}`,
      providerAccountId: id,
      workspaceAccountId: id,
      workspaceLabel: 'Team',
      createdAt: NOW,
      updatedAt: NOW,
      lastAuthenticatedAt: NOW
    })),
    providerAccountOrder: { codex: ['late', 'near'] },
    accountCooldowns: { codex: { late: NOW + 5 * 3_600_000 } }
  }
  vi.mocked(fetchBackendUsage).mockImplementation(async (options) => ({
    provider: 'codex',
    status: 'ok',
    updatedAt: Date.now(),
    error: null,
    weekly: null,
    session: {
      usedPercent: options?.codexHomePath?.endsWith('late') ? 100 : 0,
      resetsAt: NOW + 3_600_000,
      windowMinutes: 300,
      resetDescription: null
    }
  }))
  service = new RateLimitService()
  service.setProviderUsagePolicyResolver((p) => (p === 'codex' ? 'enabled' : 'disabled'))
  service.setInactiveCodexAccountsResolver(() => [
    { id: 'late', resolveHome: () => ({ kind: 'ready', managedHomePath: '/homes/late' }) }
  ])
  service.configureCodexQuotaCoordinator(
    () => settings,
    (a) => ({ kind: 'ready', homePath: a.managedHomePath }),
    (codex) => {
      settings = { ...settings, accountCooldowns: { codex } }
    }
  )
  service.start({ fetchImmediately: false })
  await vi.advanceTimersByTimeAsync(1_000)
  await vi.dynamicImportSettled()
  const state = await service.getState()
  expect(state.codexQuotaCoordinator).toMatchObject({
    enabled: true,
    running: false,
    accounts: 2,
    policy: 'soonest-reset',
    eligibleAccountIds: ['near']
  })
  expect(
    state.inactiveCodexAccounts.map((a) => [
      a.accountId,
      a.rateLimits?.usageMetadata?.readingAccount?.accountId
    ])
  ).toEqual([['late', 'late']])
  expect(state.codex?.usageMetadata?.readingAccount?.accountId).toBe('near')
  expect(service.usageReadingAccount('codex')?.home).toBe('/homes/near')
  expect(settings.accountCooldowns?.codex?.late).toBe(NOW + 3_600_000)
  expect(fetchBackendUsage).toHaveBeenCalledTimes(2)
  settings = { ...settings, automaticAccountSwitching: false }
  await vi.advanceTimersByTimeAsync(60_000)
  expect(fetchBackendUsage).toHaveBeenCalledTimes(2)
  expect((await service.getState()).codexQuotaCoordinator?.enabled).toBe(false)
})
