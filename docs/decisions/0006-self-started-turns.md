# 0006. A self-started turn alerts only when it is the last one

Status: accepted by the owner on 2026-12-25. Decisions 0003 to 0005 stand.

## Context

A conversation can wake itself: a heartbeat, a background command or a finished sub-agent
starts a turn without its owner. Paseo keeps back its attention event while the
conversation awaits agents, so the companion learned of such a finish only from its 30 s
directory poll. If the next turn began, or the unread mark was cleared, before that poll,
the reply to the owner's own message never alerted. Alerting for every finish instead
would be noise while the conversation waits.

## Decision

1. **The owner's turn alerts when it finishes**, also while work is awaited or when the next
   turn has begun. Any user message in a turn makes it the owner's. The live directory
   reports the finish; the raw event and the poll remain as fallbacks.
2. **A self-started turn is silent while something is awaited.** Unread state is untouched.
   The lock screen activity raises no alert for it either.
3. **The last self-started turn alerts once.** Its finish is held until nothing is awaited
   for five seconds, because a finished background command leaves the roster just before it
   starts the next turn. Reading it or a new turn retires it.
4. **Questions, permissions and errors alert at once**, as before.
5. **A newer alert supersedes the conversation's older ones.**

Delegated conversations stay silent (0005). A Bot's own completions all alert (0004).

## Facts used

- Owner's turn: `lastUserMessageAt` at or after `activeTurn.startedAt`, or a user message among
  the turn's timeline entries. Never message text.
- Awaited: `waitingOn` (or `backgroundWork.runningCount`), `backgroundWork.heartbeatCount`,
  `nextTurnPending` and pending requests. A heartbeat's last run is known when Paseo ends the
  schedule and the count drops.
- A finish while an earlier one is unread keeps the earlier `attentionTimestamp`. The alert then
  carries the time of the finish or of its release, so it is a new alert.

A missing fact, untagged turn or failed read alerts, as in 0003 item 7.

## Limits

- A provider's own wake-up timer is not on the wire, so such a turn counts as the last one.
- A command that never ends, such as a development server, counts as awaited work.
- A heartbeat that ends by expiry can leave the schedule up to one interval after its last run.
- If Paseo merges a finish and the next foreground turn into one update, the finish is not
  visible and does not alert.
- Holds live in memory. After a restart the poll decides an unread finish again.
