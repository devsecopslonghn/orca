import { expect, it } from 'vitest'
import { AGENT_SESSION_JOURNAL_SCHEMA_VERSION } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { parseJournalRow } from './durable-rows/journal-row-schema'

it.each([false, true])('preserves account-switch proof through a stored row: %s', (switched) => {
  const row = {
    v: AGENT_SESSION_JOURNAL_SCHEMA_VERSION,
    epoch: 'e',
    seq: 1,
    fence: 1,
    ts: 1_800_000_000_000,
    kind: 'submission',
    clientMessageId: 'continue',
    payloadFingerprint: 'fingerprint',
    providerHandle: { kind: 'codex', threadId: 'thread-1' },
    origin: 'host',
    body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Continue' }] },
    usageLimitContinuation: {
      turnItemId: 'turn-1',
      resetsAt: 1_800_000_060_000,
      resetFromSwitch: true,
      ...(switched ? { accountSwitched: true } : {})
    }
  }
  expect(parseJournalRow(JSON.stringify(row))).toEqual({ ok: true, row })
  expect(
    parseJournalRow(
      JSON.stringify({
        ...row,
        usageLimitContinuation: { ...row.usageLimitContinuation, futureSwitchProof: true }
      })
    )
  ).toEqual({ ok: false, unreadable: true })
})
