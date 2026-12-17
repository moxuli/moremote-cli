# 0005. Sub-agents never alert the owner

Status: accepted by the owner on 2026-12-17. Supersedes the workspace-root exception in
item 1 of [decision 0003](0003-quiet-agent-driven-attention.md); decision 0004 stands.

## Context

Decision 0003 let a delegated conversation (`paseo.parent-agent-id`) alert when it sat in
a known workspace different from its parent's, because the phone lists such a child as a
root. Paseo often starts sub-agents in their own worktree workspace, so their completions,
errors, questions and permissions buzzed the owner's phone. The owner's ruling: a
sub-agent reports to the agent that created it, never to the owner.

## Decision

1. **A delegated conversation never alerts, in any workspace.** Completion, error,
   question and permission are dropped. Its parent agent receives the event.
2. **A Bot's helper keeps decision 0004.** When the parent is a Bot, its helper's
   blockers follow the Bot's grace-period rules, and the Bot reports completion.
3. **Listing is unchanged.** The phone still lists a child in its own workspace as a
   root; being listed no longer implies alerting.
4. **Only positive evidence quiets an alert** (0003 item 7): when the parent read
   fails, the alert is delivered as before.

## Compatibility

The app applies the same rule to its in-app banners, haptics, sounds and Live Activity
alerts, and suppresses a sub-agent's push in the foreground. Older companions keep
pushing these alerts until updated through the managed update.
