# 0004. A grace period for Bot-handled attention

Status: accepted by the owner on 2026-12-15. Supersedes items 3 and 4 of
[decision 0003](0003-quiet-agent-driven-attention.md); its other items stand.

## Context

Decision 0003 quieted every alert from a turn a live MoRemote Bot started in a
conversation it manages: completion, error, question and permission. Nothing
backed that up. When the Bot was busy, broken or disconnected, a question,
permission or error in such a turn never reached the owner. The Bot's own wake
turns were quiet on completion and error, so a failed Bot was silent too, and
its summary never alerted.

Delegated helpers a Bot creates are hidden from the phone's list, so rule 1 of
decision 0003 dropped their alerts entirely, including their blockers.

## Decision

1. **Three outcomes.** Each candidate alert is delivered, dropped, or deferred
   for a grace period of three minutes.
2. **Who started the turn** still comes from the turn's first timeline entry
   (decision 0003, item 2). In addition, a `user_message` anywhere in the turn
   makes it the owner's turn: the owner steered it. Labels identify only the
   managing Bot and its liveness, never who started a turn. No keyword or label
   such as `moremote.bot-follow-up` decides it.
3. **The decision table.** A Bot helper is a conversation hidden by rule 1 of
   decision 0003 whose parent is a Bot.

   | Turn | Completion | Question / permission | Error |
   |---|---|---|---|
   | Managed conversation, started by its live Bot | dropped | deferred | deferred |
   | Bot helper, started by its live parent Bot | dropped | deferred | deferred |
   | Managed conversation or Bot helper, started by the owner | delivered | delivered | delivered |
   | The Bot's own conversation, any turn | delivered | delivered | delivered |
   | Hidden child whose parent is not a Bot | dropped | dropped | dropped |
   | Managed conversation without evidence, or its Bot not live | delivered | delivered | delivered |
   | Bot helper without evidence, or its Bot not live | dropped | delivered | delivered |

   The Bot's own wake-turn completion is the one summary the owner receives
   about the work it handled. Its own error is delivered at once: nothing else
   would handle it.
4. **A live Bot** is as in decision 0003, item 5, and also not in the `error`
   state. While its Bot is in error, alerts from turns it started are delivered
   at once.
5. **When the grace period ends,** the companion re-reads the conversation once.
   The deferred alert is retired, never sent, when:
   - the question or permission is no longer pending, or was replaced under the
     same ID;
   - the error's attention has cleared, a new turn has started, or a different
     error replaced it.

   While the managing Bot is itself waiting on its owner with a question or
   permission, the alert is held and checked again every 30 seconds. The
   Bot's own question already alerted. Once the Bot is free, the alert is
   published if it is still owed. If the owner handles the blocker meanwhile,
   it is retired. The last check before the alert's envelope expires publishes
   it even if the Bot still waits. Otherwise the alert is published. A read
   failure publishes it.
6. **The grace period begins when the companion first defers the subject:** a
   request (host, conversation, request ID and content fingerprint) or an error
   (host, conversation and attention time). Reconnects, new daemon generations
   and companion restarts keep that time. A reconnect does not retire a
   deferred alert that has not been sent: it stays until its re-check, or until
   the request is observed again and replaces it. The alert is due at the
   earlier of the end of its grace period and one minute before its ten-minute
   envelope expires, so an error first seen when already old is still
   delivered. An alert already past its due time is re-checked and published at
   once.
7. **No settings switch.** The behaviour is the same for every owner.
8. **No evidence means alert as before.** This covers daemons without
   agent-message provenance, failed reads, a turn whose start is outside the
   read, an unreachable linked host, and a turn another agent or Bot started.

## Implementation

The timer lives in the companion. The journal keeps a `notBefore` time and a
deferral key on each queued alert, and a `deferrals` table holds each subject's
first-deferred time. Only due alerts that passed their re-check leave the
journal. The existing poll loop runs the re-check; there is no new timer. A
deferral retired before release was never offered to the relay, so nothing is
retracted. The wire format, relay and app are unchanged.

## Compatibility

- **Journal:** the new column and table are additive, so an older companion can
  still open this journal.
- **Rollback to 0.1.18:** on start it retires the previous generation's request
  alerts, including deferred ones, and decides them again with decision 0003's
  rule, so Bot-started questions and permissions are silenced again. It ignores
  `notBefore`, so a deferred error alert is sent at once. It may also ask the
  relay to retract deferred alerts it never sent; the relay answers 404, which
  is ignored.
- **Older companions** keep decision 0003's behaviour until managed update.
- **Relay and app:** no change. The relay's presence check still suppresses an
  alert for a conversation open on the phone.

## Alternatives and consequences

Rejected alternative:

- **A relay-side timer:** the companion would upload at once with a `notBefore`
  time, and the relay would schedule delivery with its existing retry alarm. It
  would survive the host sleeping, but needs a new field and capability
  negotiation (an older relay rejects unknown fields), and the relay would learn
  that an alert was deferred.

Consequences:

- **Delay:** a real blocker in a Bot-started turn reaches the owner three
  minutes late, by design.
- **Host sleep:** if the host sleeps or the companion stops through the whole
  grace period, the alert arrives late. An error older than the ten-minute alert
  lifetime is dropped, as before.
- **A slow Bot:** a Bot that handles a blocker after three minutes causes one
  extra alert. The phone then shows the request as answered.
- **Sender provenance:** any client of the same daemon can claim an agent
  message's sender. That is within the owner's own trust boundary.
- **Cost:** a deferred alert costs one conversation read and one Bot read when
  it falls due, and again every 30 seconds while its Bot waits on its owner.

Known limits, accepted:

- A Bot that fails during the grace period releases its alerts only at their
  normal due time, at most three minutes late.
- An owner steer after a request was first decided delays its alert to the due
  time; the decision is not revisited.
- A failed snapshot read skips that cycle, and a new daemon generation sends a
  fresh alert for a request already alerted. Both predate this decision.
- Due-time re-checks run one after another, so many deferrals with slow reads
  can delay one another.

See [architecture](../specs/01-architecture.md).
