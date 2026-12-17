# 0003. Quiet attention for agent-driven work

Status: accepted by the owner on 2026-12-13, shipped in 0.1.17. Items 3 and 4 are
superseded by [decision 0004](0004-bot-grace-period-attention.md). Item 1's workspace-root
exception is superseded by [decision 0005](0005-subagents-never-alert.md).

## Context

The phone lists a delegated child conversation only when it and its parent sit
in known, different workspaces. The companion still alerted for every hidden
child, so the owner received notifications for conversations the app never shows.

A MoRemote Bot is a supervisor conversation labelled `moremote.bot`. It drives
the owner's own conversations by sending agent messages. A conversation it
manages carries `moremote.supervisor` with the Bot's agent ID. Every turn a Bot
started alerted the owner, although the Bot handles that turn's outcome. The
Bot's own wake turns also alerted, with routine summaries.

A Paseo timeline gives each turn a `turnId`. The first entry of a turn is
either a `user_message`, or a tool call carrying `agentMessage` with its
sender's agent ID. Agent messages do not move `lastUserMessageAt`.

## Decision

1. **Unlisted conversations never alert.** A delegated conversation
   (`paseo.parent-agent-id`) alerts only when it is a workspace root: its parent
   is known and both workspaces are known and different. This uses the same rule
   as the phone's conversation list and applies to completion, error, question
   and permission.
2. **The first entry of a turn identifies who started it.** A `user_message`
   means the owner started it. An agent message names the sender.
3. **Superseded by decision 0004.** **A turn started by the managing live Bot does not alert.** This applies when
   the sender equals the conversation's `moremote.supervisor` label and the
   sender is a live Bot. It covers completion, error, question and permission.
   The Bot's watcher wakes it for pending requests and errors. What it cannot
   decide, it asks in its own conversation, and that question alerts.
4. **Superseded by decision 0004.** **A live Bot's wake turns alert only for its questions.** A wake is a turn in
   the Bot's own conversation started by its own agent message. Its completion
   and error do not alert. Its questions and permissions alert, because that is
   how the Bot escalates.
5. **A live Bot** is not archived, carries a non-empty `moremote.bot` label and
   is not dormant. A Bot is dormant when its last user message, or its creation
   time if there is none, is older than its dormancy window. The window is
   `moremote.bot-dormancy-hours`, 24 hours by default. A dormant Bot's watcher
   has exited, so nothing would handle the request.
6. **Everything else is unchanged.** This includes turns the owner starts in a
   managed conversation, and turns started by any other agent, schedule or
   orchestrator.
7. **Only positive evidence quiets an alert.** The alert is delivered as before
   in each of these cases:
   - a label is missing or empty;
   - the turn's first entry is outside the bounded read;
   - the sender is unknown;
   - a read fails.
8. **Quieted occurrences are never queued.** There is nothing to retract and no
   receipt to reconcile. Live Activity already excludes delegated conversations
   and is unchanged.

## Compatibility

- **Every app version:** the change does not touch the wire format, relay or
  app. It reaches every installed app version once the companion updates.
- **Older companions:** they keep alerting until updated through the existing
  managed update. The app cannot drop a delivered push without Apple's
  notification filtering entitlement. That capability is not pursued here.
- **Older Paseo daemons:** a daemon without labels, turn IDs or agent message
  senders provides no evidence, so it alerts as before.
- **Owners without Bots:** only rule 1 changes their notifications.
- **Existing conversations:** the rules read current labels when an alert would
  be sent. They need no migration or stored state.

## Alternatives and consequences

Rejected alternatives:

- **Filtering in the phone's notification service:** it needs the filtering
  entitlement, and the service cannot see who started a turn.
- **Quieting every agent-started turn:** it would silence schedules and other
  orchestrators the owner may rely on.
- **Quieting a managed conversation entirely:** it would hide turns the owner
  started, and the owner asked to keep those.

Consequences:

- **Hidden children waiting on the owner:** a hidden child waiting for permission
  no longer alerts. The owner sees it through its parent.
- **Cost:** a candidate alert costs one bounded timeline read, and a snapshot read
  when the sender or parent is not already known. Only conversations whose labels
  can match rules 1, 3 or 4 pay this cost. Ordinary conversations do no extra
  reads.
- **Turn ownership:** an owner question in a Bot-started turn is left to the Bot.
  An owner-started turn in a managed conversation still alerts for a question the
  Bot may answer first. The notification then opens a conversation that shows the
  Bot's answer.

See [architecture](../specs/01-architecture.md).
