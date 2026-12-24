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
5. **A newer alert supersedes the conversation's older ones.** An undelivered alert is also
   withdrawn when the owner reads the conversation, but not when a new turn clears the mark.
6. **One record per finished turn, one place that decides.** The live directory, the daemon's
   event and the poll only report what they saw. `FinishedTurns` keeps one record per turn, so
   turns never share an owner, a read or a wait, and every path passes the same five seconds.
   Errors and requests do not go through it and never wait for it.
7. **A turn nobody spoke in is no finish.** Paseo gives a notice or a task report written between
   turns a turn id of its own. A self-started turn without a word from the assistant never
   alerts; the silent finish before it, if any, is still the last one.
8. **The lock screen shows a finish as running until it is decided.** The relay announces a finish
   only when it directly follows a running phase, so the alert and its phase go out together. A
   finish that stays silent shows as finished without an alert, and as running again for the last
   five seconds before its release.

Delegated conversations stay silent (0005). A Bot's own completions all alert (0004).

## Facts used

- Owner's turn: `lastUserMessageAt` at or after `activeTurn.startedAt`, or a user message among
  the turn's timeline entries. Never message text.
- Completed: `turnMetrics` on the last reply of a turn. When a message is queued, Paseo starts
  its turn without marking a finish or going idle. The change of `activeTurn` then ends the
  owner's turn, and this stamp tells a completed turn from a stopped one.
- Awaited: `waitingOn` (or `backgroundWork.runningCount`), `backgroundWork.heartbeatCount`,
  `nextTurnPending` and pending requests. A heartbeat's last run is known when Paseo ends the
  schedule and the count drops.
- A finish while an earlier one is unread keeps the earlier `attentionTimestamp`. The turn's id
  identifies the alert instead, also after a reconnect. When the turn is unknown, any alert
  of that time or later covers it. The alert carries the time of the finish or of its release.
- `updatedAt` orders two views of a conversation. An answer older than the live directory's row
  decides nothing.
- Read by the owner: the unread mark is gone and no new turn shows. Paseo clears the mark for a
  new turn in the same update that shows the turn.

A missing fact, untagged turn or failed read alerts, as in 0003 item 7.

## Limits

- A provider's own wake-up timer is not on the wire, so such a turn counts as the last one.
- A command that never ends, such as a development server, counts as awaited work.
- A heartbeat that ends by expiry can leave the schedule up to one interval after its last run.
- If Paseo merges a finish and the next foreground turn into one update, the finish is not
  visible and does not alert.
- If a turn's start cleared the unread mark, reading the conversation while that turn runs
  changes nothing Paseo reports. An undelivered alert of the turn before is then still sent.
- The journal keeps which turn is a conversation's silent finish, for seven days. After a reconnect or
  restart an unread one is decided again however old it is; one whose mark a running turn cleared
  meanwhile is not. Archiving or removing the conversation drops it.
- Without the live directory or while disconnected, a finish and a next turn between two views
  stay unseen, so the owner's finish does not alert if a self-started one followed meanwhile.
- A finish directly followed by a queued message alerts only from the live directory and only with
  the completion stamp. Paseo versions or providers without `turnMetrics` give no evidence; that
  reply then waits for the conversation's next alert.
- A question does not remove an older finish from the companion's queue. The phone replaces it on
  display.
