import type { CodexManagedAccount } from '../../../shared/agent-accounts/managed-account-types'
import { normalizeProviderAccountOrder } from '../../../shared/agent-accounts/provider-account-order'
import { readPausedAccountIds } from '../../../shared/settings/paused-accounts'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { CodexQuotaCoordinatorStatus } from '../../../shared/agent-usage/rate-limits/codex-quota-coordinator-status'
import { indexAccountUsageObservations } from '../../../shared/agent-usage/rate-limits/account-usage-observations'
import {
  codexQuotaReadingIsFresh,
  orderCodexAccountsByReset
} from '../../../shared/agent-accounts/codex-quota-order'
import { rateLimitShowsRoom } from '../../../shared/agent-usage/rate-limits/rate-limit-spent-windows'

export type CodexQuotaSettings = Pick<
  GlobalSettings,
  | 'automaticAccountSwitching'
  | 'codexManagedAccounts'
  | 'pausedAccounts'
  | 'providerAccountOrder'
  | 'accountCooldowns'
> &
  Partial<
    Pick<GlobalSettings, 'activeCodexManagedAccountId' | 'activeCodexManagedAccountIdsByRuntime'>
  >
type Host = {
  settings: () => CodexQuotaSettings
  reading: (id: string) => ProviderRateLimits | null
  fetch: (account: CodexManagedAccount, signal: AbortSignal) => Promise<ProviderRateLimits | null>
  apply: (account: CodexManagedAccount, reading: ProviderRateLimits) => void
}
const PERIOD_MS = 60_000
const RESET_GRACE_MS = 15_000

/** Owns host quota observation, never a task, account selection, or credit-reset redemption. */
export class CodexQuotaCoordinator {
  private timer?: ReturnType<typeof setTimeout>
  private controller?: AbortController
  private active = false
  private pass?: Promise<void>
  private completedAt: number | null = null
  private nextAt: number | null = null
  private error: string | null = null
  private cursor = 0
  private readonly retry = new Map<string, { at: number; failures: number; revision: number }>()

  constructor(private readonly host: Host) {}

  private accounts(): CodexManagedAccount[] {
    const settings = this.host.settings()
    if (settings.automaticAccountSwitching !== true) {
      return []
    }
    const paused = readPausedAccountIds(settings, 'codex')
    return normalizeProviderAccountOrder(
      settings.codexManagedAccounts,
      settings.providerAccountOrder?.codex
    ).filter(
      (a) =>
        !paused.has(a.id) &&
        a.managedHomeRuntime !== 'wsl' &&
        !(a.signedOutAt !== undefined && a.lastAuthenticatedAt <= a.signedOutAt)
    )
  }

  private current(account: CodexManagedAccount): boolean {
    return (
      this.active &&
      this.accounts().some(
        (a) =>
          a.id === account.id &&
          a.managedHomePath === account.managedHomePath &&
          a.lastAuthenticatedAt === account.lastAuthenticatedAt
      )
    )
  }

  status(): CodexQuotaCoordinatorStatus {
    const now = Date.now()
    const accounts = this.accounts()
    const readings = accounts.map((a) => ({ accountId: a.id, rateLimits: this.host.reading(a.id) }))
    const eligible = accounts.filter((a) => {
      const reading = this.host.reading(a.id)
      return (
        reading &&
        codexQuotaReadingIsFresh(reading, now) &&
        rateLimitShowsRoom(reading) &&
        (this.host.settings().accountCooldowns?.codex?.[a.id] ?? 0) <= now
      )
    })
    return {
      enabled: this.active && this.accounts().length > 0,
      running: this.pass !== undefined,
      lastCompletedAt: this.completedAt,
      nextScanAt: this.nextAt,
      policy: 'soonest-reset',
      accounts: accounts.length,
      eligibleAccountIds: orderCodexAccountsByReset(
        eligible,
        indexAccountUsageObservations(null, readings),
        now
      ).map((a) => a.id),
      lastError: this.error
    }
  }

  start(): void {
    if (this.active) {
      return
    }
    this.active = true
    this.schedule(1_000)
  }

  stop(): void {
    this.active = false
    clearTimeout(this.timer)
    this.timer = undefined
    this.nextAt = null
    this.controller?.abort()
  }

  private schedule(delay: number): void {
    if (!this.active) {
      return
    }
    clearTimeout(this.timer)
    this.nextAt = Date.now() + Math.max(1_000, delay)
    this.timer = setTimeout(
      () => {
        void this.scan()
      },
      Math.max(1_000, delay)
    )
    this.timer.unref?.()
  }

  scan(): Promise<void> {
    if (this.pass) {
      return this.pass
    }
    if (!this.active) {
      return Promise.resolve()
    }
    clearTimeout(this.timer)
    this.nextAt = null
    const controller = new AbortController()
    this.controller = controller
    const timeout = setTimeout(() => controller.abort(), 45_000)
    timeout.unref?.()
    const pass = this.readAccounts(controller.signal)
      .catch((error) => {
        this.error = error instanceof Error ? error.message : String(error)
      })
      .finally(() => {
        if (controller.signal.aborted && this.active) {
          this.error = 'Quota scan timed out'
        }
        clearTimeout(timeout)
        if (this.pass === pass) {
          this.pass = undefined
        }
        this.completedAt = Date.now()
        if (this.controller === controller) {
          this.controller = undefined
        }
        this.schedule(this.nextDelay())
      })
    this.pass = pass
    return pass
  }

  private async readAccounts(signal: AbortSignal): Promise<void> {
    this.error = null
    const accounts = this.accounts()
    const ids = new Set(accounts.map((a) => a.id))
    for (const id of this.retry.keys()) {
      if (!ids.has(id)) {
        this.retry.delete(id)
      }
    }
    const start = this.cursor % Math.max(1, accounts.length)
    for (let index = 0; index < accounts.length; index++) {
      const account = accounts[(start + index) % accounts.length]!
      if (signal.aborted || !this.active) {
        break
      }
      if (!this.current(account)) {
        continue
      }
      const retry = this.retry.get(account.id)
      if (retry && retry.revision === account.lastAuthenticatedAt && retry.at > Date.now()) {
        continue
      }
      let fresh: ProviderRateLimits | null = null
      this.cursor = (start + index + 1) % accounts.length
      try {
        fresh = await this.host.fetch(account, signal)
      } catch {
        /* Sibling accounts still run. */
      }
      if (signal.aborted || !this.current(account)) {
        continue
      }
      if (fresh?.status === 'ok') {
        this.retry.delete(account.id)
      } else {
        const failures = (retry?.revision === account.lastAuthenticatedAt ? retry.failures : 0) + 1
        const at = Date.now() + Math.min(600_000, PERIOD_MS * 2 ** Math.min(failures - 1, 4))
        this.retry.set(account.id, { at, failures, revision: account.lastAuthenticatedAt })
      }
      if (fresh) {
        this.host.apply(account, fresh)
      }
    }
  }

  private nextDelay(): number {
    const now = Date.now()
    let next = now + PERIOD_MS
    for (const account of this.accounts()) {
      const reading = this.host.reading(account.id)
      const retry = this.retry.get(account.id)
      for (const window of [reading?.session, reading?.weekly, reading?.monthly]) {
        const reset = window?.resetsAt
        if (typeof reset !== 'number' || !Number.isFinite(reset)) {
          continue
        }
        const due = reset + RESET_GRACE_MS
        if (due > now && (!retry || retry.at <= due)) {
          next = Math.min(next, due)
        }
      }
    }
    return Math.max(10_000, next - now)
  }
}
