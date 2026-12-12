import type { CodexManagedAccount } from '../../../shared/agent-accounts/managed-account-types'
import { getObservedAccountUsage } from '../../../shared/agent-usage/rate-limits/account-usage-observations'
import { reconcileCodexQuotaCooldown } from '../../../shared/agent-accounts/codex-quota-order'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { ResolvedCodexManagedHome } from '../inactive-codex-home'
import { withUsageReadingAccount } from '../providers/usage-reading-account'
import { CodexQuotaCoordinator, type CodexQuotaSettings } from './codex-quota-coordinator'
import { RateLimitServiceTargetUsageRead } from './service-target-usage-read'
import { normalizeCodexRuntimeSelection } from '../../codex-accounts/account-management/runtime-selection'

export abstract class RateLimitServiceCodexQuotaCoordinator extends RateLimitServiceTargetUsageRead {
  private coordinator?: CodexQuotaCoordinator

  configureCodexQuotaCoordinator(
    settings: () => CodexQuotaSettings,
    resolveHome: (account: CodexManagedAccount) => ResolvedCodexManagedHome,
    saveCooldowns: (cooldowns: Record<string, number>) => void
  ): void {
    this.coordinator?.stop()
    const reading = (id: string) =>
      getObservedAccountUsage(this.cachedAccountUsage('codex', true), {
        accountId: id,
        runtime: 'host',
        wslDistro: null
      })
    this.coordinator = new CodexQuotaCoordinator({
      settings,
      reading,
      fetch: async (account, signal) => {
        if (!this.isProviderUsageEnabled('codex') || this.isRetryAfterActive(reading(account.id))) {
          return null
        }
        const home = resolveHome(account)
        if (home.kind !== 'ready') {
          return null
        }
        const [{ fetchBackendUsage }, { readCodexBackendOnlyUsage }] = await Promise.all([
          import('../providers/codex/codex-app-server-spawn'),
          import('../providers/codex/codex-backend-only-usage')
        ])
        const fresh = await fetchBackendUsage(
          {
            codexHomePath: home.homePath,
            signal,
            networkProxySettings: this.networkProxySettingsResolver?.()
          },
          readCodexBackendOnlyUsage
        )
        return (
          fresh &&
          withUsageReadingAccount(fresh, {
            accountId: account.id,
            runtime: 'host',
            wslDistro: null
          })
        )
      },
      apply: (account, fresh) => {
        const previous = reading(account.id)
        if (previous && previous.updatedAt > fresh.updatedAt) {
          return
        }
        this.applyCoordinatorReading(
          account,
          fresh,
          previous,
          normalizeCodexRuntimeSelection(settings()).host === account.id
        )
        const cooldowns = settings().accountCooldowns?.codex ?? {}
        const next = reconcileCodexQuotaCooldown(previous, fresh, cooldowns[account.id], Date.now())
        if (next !== cooldowns[account.id]) {
          const updated = { ...cooldowns }
          if (next === undefined) {
            delete updated[account.id]
          } else {
            updated[account.id] = next
          }
          saveCooldowns(updated)
        }
      }
    })
  }

  private applyCoordinatorReading(
    account: CodexManagedAccount,
    fresh: ProviderRateLimits,
    before: ProviderRateLimits | null,
    selected: boolean
  ): void {
    const id = account.id
    const applied = this.applyStalePolicy(fresh, before)
    this.inactiveCodexCache.set(id, applied)
    this.recordUsageReading(applied, id)
    if (this.codexFetchTarget.runtime === 'host' && selected) {
      this.rememberUsageReadingAccount(
        'codex',
        this.codexFetchTarget,
        account.managedHomePath,
        this.getCodexProvenance(this.codexFetchTarget, account.managedHomePath)
      )
      this.updateState({ ...this.state, codex: applied })
    } else {
      this.pushToRenderer()
    }
  }

  protected startCodexQuotaCoordinator(): void {
    this.coordinator?.start()
  }
  protected stopCodexQuotaCoordinator(): void {
    this.coordinator?.stop()
  }
  protected codexQuotaCoordinatorSnapshot() {
    return this.coordinator ? { codexQuotaCoordinator: this.coordinator.status() } : {}
  }
}
