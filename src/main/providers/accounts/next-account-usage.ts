import { getObservedAccountUsage } from '../../../shared/agent-usage/rate-limits/account-usage-observations'
import type { RateLimitService } from '../../rate-limits/service/rate-limit-service'
import type { RecoveryHistorySubject } from './account-recovery-history'

export function latestAccountReading(
  observations: ReturnType<RateLimitService['cachedAccountUsage']> | undefined,
  accountId: string | null
) {
  return (
    (observations &&
      getObservedAccountUsage(observations, { accountId, runtime: 'host', wslDistro: null })) ??
    null
  )
}

export const recoveryModelWindow = (chats: readonly RecoveryHistorySubject[]) =>
  chats.some((entry) =>
    /^(?:claude-)?fable(?:-|$)/i.test(
      entry.record?.options?.model ?? ('model' in entry ? (entry.model ?? '') : '')
    )
  )
    ? 'fableWeekly'
    : undefined
