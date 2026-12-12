# Codex quota coordination on a headless server

With automatic account switching enabled, the host keeps quota observations for saved Codex accounts independently of chats and connected clients. A desktop or phone can disconnect while the server continues monitoring accounts and handling usage-limit recovery.

## Observe quota independently of tasks

The coordinator starts with the server's account services. It reads each eligible host account sequentially, usually once a minute after the previous scan completes. A known provider reset can schedule a scan sooner, with a short grace period for the provider to publish the new window.

Background reads use the existing HTTP-only subscription usage reader. They do not launch Codex, select an account, rotate credentials or redeem reset credits. Paused, signed-out and WSL accounts are excluded. Normal account launch can still renew expired credentials when needed.

Scans are single-flight, abort on shutdown and have a 45-second deadline. Failed reads back off, and a stalled account does not permanently prevent later accounts from being checked. A result is discarded if its account was removed, paused or reauthenticated during the read.

## Select an account when recovery needs one

Automatic Codex recovery considers accounts from the saved priority list and prefers confirmed available quota whose five-hour window resets soonest. Equal reset times retain the saved priority order. Unknown or stale readings follow confirmed available readings and require revalidation before selection.

For example, if account A has quota until 14:00 and account B has quota until 16:00, recovery prefers A. An account with an exhausted weekly window is unavailable even if its five-hour meter has room. Reset timestamps come from provider observations; the host does not assume that every error means a new five-hour wait.

A running task is not preempted merely because another account resets. The coordinator updates the pool, and the existing recovery path consumes that snapshot when a quota stop requires a switch. Manual account selection keeps its existing behavior.

Available quota snapshots are trusted for up to two minutes, provided none of their reported windows has already reset. Cooldown reconciliation honors actual exhausted windows and observed rollover. A fresh usage meter alone does not clear a future hold caused by a provider failure.

## Continue the same conversation

The recovery path attributes a quota stop to the runtime fence that reported it, including a turn resumed under a later runtime. History compatibility, authentication, pause and cooldown checks remain in force before switching.

Verified account changes, a newly observed quota window and successful root tool work allow a fresh recovery attempt. Repeated attempts against the same account and window retain the retry guard. The optional `accountSwitched` proof is declared in request and durable storage schemas so it survives persistence and replay; undeclared future storage fields remain refused.

The server and existing automatic continuation settings must remain enabled. Monitoring does not submit new user work by itself and does not bypass the normal conversation recovery rules.

## Inspect the background state

A read-only `accounts.list` call with `refreshUsage: false` includes `rateLimits.codexQuotaCoordinator`:

| Field                | Meaning                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`            | Monitoring is active for at least one eligible account.                                                                               |
| `running`            | A scan is currently in progress.                                                                                                      |
| `lastCompletedAt`    | Completion time of the previous scan.                                                                                                 |
| `nextScanAt`         | Scheduled start time of the next scan.                                                                                                |
| `policy`             | `soonest-reset`.                                                                                                                      |
| `accounts`           | Number of accounts included in monitoring.                                                                                            |
| `eligibleAccountIds` | Available account pool in reset order, including the current account if eligible. The recovery selector excludes its current account. |
| `lastError`          | Scan-level failure, if any; this is not a per-account authentication diagnosis.                                                       |

Reading this snapshot does not initiate a scan. The coordinator stops with the host rate-limit service.

## Compatibility with Orca 1.4.308

The 1.4.308 port keeps upstream account-skip logging, user-triggered Codex refresh retry handling, Antigravity backup verification and quota-limited goal recovery that respects a user pause. It also retains the upstream failure-specific switch release behavior. Quota observation, reset ordering and durable switch proof remain local additions. The existing cooldown-key helper lives in the account-usage module and is re-exported by the selector.
