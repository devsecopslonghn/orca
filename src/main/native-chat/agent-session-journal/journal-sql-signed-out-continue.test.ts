import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { agentSessionFailureFact } from '../../../shared/agent-session/failures/agent-session-failure'
import { agentSessionFailureWords } from '../../../shared/agent-session/failures/agent-session-failure-words'
import type { AgentJournalItemBody } from '../../../shared/agent-session/journal/agent-session-journal-types'
import {
  agentJournalItemKey,
  agentJournalSubmissionKey
} from '../../../shared/agent-session/journal/agent-session-journal-item-key'
import { agentSessionSendBodyFingerprint } from '../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { ensureAgentSessionAttachmentClaimTables } from '../agent-session-attachments/agent-session-attachment-claims'
import Database from '../../sqlite/sync-database'
import {
  usageLimitContinueMessageId,
  usageLimitContinueTag
} from '../agent-session-wire/recovery/structured-agent-session-usage-limit-chain'
import { applyJournalDomainDispatch } from './journal-domain-dispatch'
import { applyJournalDomainItem } from './journal-domain-item'
import { migrateJournalDomainSchema } from './journal-domain-schema'
import { applyJournalDomainSubmission } from './journal-domain-submission-admission'
import { JournalSqlScope } from './journal-sql-scope'
import { JournalSqlStatusContext } from './journal-sql-status-context'
import { readJournalSqlUsageLimitCut } from './journal-sql-status-cuts'
import {
  readJournalSqlSignedOutContinue,
  readJournalSqlSweepCut
} from './journal-sql-signed-out-continue'

const NOW = 1_800_000_000_000
const HOUR = 60 * 60_000
const target = { sessionId: 'chat-1', epoch: 'e' }
const facts = {
  identity: {
    ...target,
    workspaceId: 'workspace',
    hostId: 'host',
    agent: 'codex' as const,
    providerHandle: null
  }
}

let dir = ''
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orca-signed-out-continue-'))
  db = new Database(join(dir, 'journal.db'))
  migrateJournalDomainSchema(db)
  ensureAgentSessionAttachmentClaimTables(db)
  db.prepare(
    `INSERT INTO journal_chat_state(workspace_id,session_id,epoch,last_sequence,highest_fence)
     VALUES('workspace','chat-1','e',10,1)`
  ).run()
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const inWriter = (write: () => void) => {
  db.exec('BEGIN IMMEDIATE')
  write()
  db.exec('COMMIT')
}

function appendItem(
  itemId: string,
  body: AgentJournalItemBody,
  fence: number,
  turnItemId?: string
): string {
  const identity = { provider: 'codex' as const, threadId: 't', turnId: itemId, ordinal: 0 }
  inWriter(() =>
    applyJournalDomainItem(
      db,
      target,
      {
        kind: 'item',
        identity,
        body,
        options: {
          fence,
          turnScope: turnItemId ? { kind: 'turn', turnItemId } : { kind: 'thread' }
        }
      },
      NOW
    )
  )
  return agentJournalItemKey(identity)
}

function submit(
  clientMessageId: string,
  origin: 'host' | 'client',
  fence: number,
  state: 'accepted' | 'rejected',
  at: number,
  usageLimitContinuation?: {
    turnItemId: string
    resetsAt: number
    resetFromSwitch: true
    accountSwitched?: true
  }
): void {
  const body = {
    kind: 'message' as const,
    role: 'user' as const,
    blocks: [{ type: 'text' as const, text: 'go' }]
  }
  inWriter(() => {
    applyJournalDomainSubmission(
      db,
      dir,
      target,
      {
        kind: 'submission',
        input: {
          clientMessageId,
          body,
          payloadFingerprint: agentSessionSendBodyFingerprint('chat-1', body),
          fence,
          handoverRecorded: true,
          origin,
          ...(usageLimitContinuation ? { usageLimitContinuation } : {}),
          source: { kind: 'user' }
        }
      },
      facts,
      at
    )
    applyJournalDomainDispatch(
      db,
      target,
      {
        kind: 'dispatch',
        input:
          state === 'accepted'
            ? { clientMessageId, fence, state: 'accepted', providerIdentity: null }
            : {
                clientMessageId,
                fence,
                state: 'rejected',
                ...agentSessionFailureWords(agentSessionFailureFact('notSignedIn'), {
                  surface: 'rejection'
                })
              }
      },
      at
    )
  })
}

function appendFailedTurn(
  id: string,
  clientMessageId: string,
  fence: number,
  completedAt: number,
  failure: ReturnType<typeof agentSessionFailureFact>
): string {
  const turnItemId = appendItem(
    id,
    {
      kind: 'turn',
      turnId: id,
      userItemId: agentJournalSubmissionKey(clientMessageId),
      state: 'completed',
      outcome: 'failure',
      startedAt: completedAt - 400,
      completedAt
    },
    fence
  )
  appendItem(
    `status-${id}`,
    { kind: 'status', ...agentSessionFailureWords(failure, { surface: 'row' }), tone: 'error' },
    fence,
    turnItemId
  )
  return turnItemId
}

const readCuts = () => {
  const ctx = new JournalSqlStatusContext(new JournalSqlScope(db, target.sessionId, target.epoch))
  return {
    usageLimitCut: readJournalSqlUsageLimitCut(ctx),
    signedOutContinue: readJournalSqlSignedOutContinue(ctx)
  }
}

it.each([1, 3])(
  'attributes a resumed turn quota stop to its reporting runtime fence %s',
  (fence) => {
    const resetsAt = NOW + 2 * HOUR
    submit('resumed-user', 'client', 1, 'accepted', NOW - 10_000)
    const turnItemId = appendItem(
      'resumed-turn',
      {
        kind: 'turn',
        turnId: 'resumed-turn',
        userItemId: agentJournalSubmissionKey('resumed-user'),
        state: 'running',
        startedAt: NOW - 5_000
      },
      1
    )
    appendItem(
      'resumed-turn',
      {
        kind: 'turn',
        turnId: 'resumed-turn',
        userItemId: agentJournalSubmissionKey('resumed-user'),
        state: 'completed',
        outcome: 'failure',
        startedAt: NOW - 5_000,
        completedAt: NOW
      },
      fence
    )
    appendItem(
      'resumed-limit',
      {
        kind: 'status',
        tone: 'error',
        ...agentSessionFailureWords(
          agentSessionFailureFact('usageLimitReached', { usageLimit: { resetsAt } }),
          { surface: 'row' }
        )
      },
      fence,
      turnItemId
    )
    const ctx = new JournalSqlStatusContext(new JournalSqlScope(db, target.sessionId, target.epoch))
    expect(ctx.itemFence(turnItemId)).toBe(1)
    expect(readCuts().usageLimitCut).toMatchObject({ turnItemId, resetsAt, fence, chain: 0 })

    const opener = usageLimitContinueMessageId(
      NOW + 1_000,
      usageLimitContinueTag({ turnItemId, resetsAt }),
      '0000000000000001'
    )
    submit(opener, 'host', fence + 1, 'accepted', NOW + 1_000)
    appendFailedTurn(
      'resumed-signed-out',
      opener,
      fence + 1,
      NOW + 1_500,
      agentSessionFailureFact('notSignedIn')
    )
    expect(readCuts().signedOutContinue).toMatchObject({
      turnItemId,
      resetsAt,
      fence,
      signedOut: { fence: fence + 1, at: NOW + 1_500 }
    })
  }
)

it.each(['switched', 'new-window', 'same-window', 'early-window', 'wrong-turn'] as const)(
  'allows another quota scan after a verified recovery boundary without tool work: %s',
  (recovery) => {
    const reset = NOW + HOUR
    submit('user-window', 'client', 1, 'accepted', NOW - 10_000)
    const previous = appendFailedTurn(
      'window-previous',
      'user-window',
      1,
      NOW - 5_000,
      agentSessionFailureFact('usageLimitReached', { usageLimit: { resetsAt: reset } })
    )
    const at = recovery === 'new-window' || recovery === 'same-window' ? reset + 1 : NOW
    const message = usageLimitContinueMessageId(
      at,
      usageLimitContinueTag({ turnItemId: previous, resetsAt: reset }),
      '0000000000000001'
    )
    submit(
      message,
      'host',
      2,
      'accepted',
      at,
      recovery === 'switched' || recovery === 'wrong-turn'
        ? {
            turnItemId: recovery === 'wrong-turn' ? 'unrelated' : previous,
            resetsAt: reset,
            resetFromSwitch: true,
            accountSwitched: true
          }
        : undefined
    )
    const current = appendFailedTurn(
      'window-current',
      message,
      2,
      at + 500,
      agentSessionFailureFact('usageLimitReached', {
        usageLimit: {
          resetsAt:
            recovery === 'same-window' || recovery === 'switched' || recovery === 'wrong-turn'
              ? reset
              : reset + 5 * HOUR
        }
      })
    )
    expect(readCuts().usageLimitCut).toMatchObject({
      turnItemId: current,
      chain: recovery === 'switched' || recovery === 'new-window' ? 0 : 1
    })
  }
)

it.each(['none', 'completed', 'failed', 'running', 'nonzero', 'other-turn'] as const)(
  'resets a quota retry chain only for successful root work in its own turn: %s',
  (work) => {
    const resetsAt = NOW + 2 * HOUR
    const failure = agentSessionFailureFact('usageLimitReached', { usageLimit: { resetsAt } })
    submit('user-progress', 'client', 1, 'accepted', NOW - 10_000)
    const previous = appendFailedTurn('previous', 'user-progress', 1, NOW - 5_000, failure)
    const message = usageLimitContinueMessageId(
      NOW,
      usageLimitContinueTag({ turnItemId: previous, resetsAt }),
      '0000000000000001'
    )
    submit(message, 'host', 2, 'accepted', NOW)
    const continued = appendItem(
      'continued',
      {
        kind: 'turn',
        turnId: 'continued',
        userItemId: agentJournalSubmissionKey(message),
        state: 'running',
        startedAt: NOW
      },
      2
    )
    if (work !== 'none') {
      appendItem(
        'work',
        {
          kind: 'tool-call',
          name: 'shell',
          input: { command: 'build' },
          state: work === 'failed' || work === 'running' ? work : 'completed',
          ...(work === 'nonzero' ? { exitCode: 1 } : {})
        },
        2,
        work === 'other-turn' ? previous : continued
      )
    }
    appendFailedTurn('continued', message, 2, NOW + 40 * 60_000, failure)
    expect(readCuts().usageLimitCut).toMatchObject({
      turnItemId: continued,
      chain: work === 'completed' ? 0 : 1
    })
  }
)

it('sees through signed-out host continues (failed turn, multi-hop, and refused submission) without leaking into usageLimitCut', () => {
  const resetsAt = NOW + 2 * HOUR
  submit('user-1', 'client', 1, 'accepted', NOW - 10_000)
  const turnItemId = appendFailedTurn(
    'turn-1',
    'user-1',
    1,
    NOW - 5_000,
    agentSessionFailureFact('usageLimitReached', { usageLimit: { resetsAt } })
  )
  const tag = usageLimitContinueTag({ turnItemId, resetsAt })
  expect(readCuts().usageLimitCut).toMatchObject({ turnItemId, resetsAt, chain: 0, fence: 1 })
  expect(readCuts().signedOutContinue).toBeNull()

  const continue1 = usageLimitContinueMessageId(NOW, tag, '0000000000000001')
  submit(continue1, 'host', 2, 'accepted', NOW)
  appendFailedTurn('turn-2', continue1, 2, NOW + 500, agentSessionFailureFact('notSignedIn'))
  expect(readCuts()).toEqual({
    usageLimitCut: null,
    signedOutContinue: {
      turnItemId,
      resetsAt,
      chain: 0,
      fence: 1,
      turnEndedAt: NOW - 5_000,
      signedOut: { at: NOW + 500, fence: 2 }
    }
  })

  const continue2 = usageLimitContinueMessageId(NOW + 2_000, tag, '0000000000000002')
  submit(continue2, 'host', 3, 'rejected', NOW + 2_000)
  expect(readCuts()).toEqual({
    usageLimitCut: null,
    signedOutContinue: {
      turnItemId,
      resetsAt,
      chain: 0,
      fence: 1,
      turnEndedAt: NOW - 5_000,
      signedOut: { at: NOW + 2_000, fence: 3 }
    }
  })

  submit('user-after', 'client', 3, 'accepted', NOW + 4_000)
  appendFailedTurn(
    'turn-user',
    'user-after',
    3,
    NOW + 4_500,
    agentSessionFailureFact('notSignedIn')
  )
  expect(readCuts()).toEqual({ usageLimitCut: null, signedOutContinue: null })
})

it('does not repeat request-boundary SQLite queries for healthy completed chats', () => {
  submit('healthy-1', 'client', 1, 'accepted', NOW)
  appendItem(
    'turn-healthy-1',
    {
      kind: 'turn',
      turnId: 'turn-healthy-1',
      userItemId: agentJournalSubmissionKey('healthy-1'),
      state: 'completed',
      outcome: 'success',
      startedAt: NOW,
      completedAt: NOW + 500
    },
    1
  )
  const countRows = (read: (ctx: JournalSqlStatusContext) => unknown) => {
    const scope = new JournalSqlScope(db, target.sessionId, target.epoch)
    read(new JournalSqlStatusContext(scope))
    return scope.work.rows
  }
  const baseRows = countRows(readJournalSqlUsageLimitCut)
  expect(countRows(readJournalSqlSweepCut)).toBe(baseRows)
})
