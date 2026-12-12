export type CodexQuotaCoordinatorStatus = {
  enabled: boolean
  running: boolean
  lastCompletedAt: number | null
  nextScanAt: number | null
  policy: 'soonest-reset'
  accounts: number
  eligibleAccountIds: string[]
  lastError: string | null
}
