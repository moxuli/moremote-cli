# Quiet attention for agent-driven work

**Goal:** Implement [decision 0003](../decisions/0003-quiet-agent-driven-attention.md).
Hidden child conversations, turns started by a managing live Bot, and a live
Bot's own wake summaries do not alert the phone.

**Architecture:** A new pure module decides whether to quiet an alert. It is
given injected reads and never throws. `OfficialClient` consults it just before
it emits an attention event. The check runs only for agents carrying a
delegation label or a MoRemote Bot label; other agents emit exactly as before.
Nothing reaches the journal, relay, wire format or app when an alert is quieted.

**Tech stack:** TypeScript on Node 24. The pinned `@getpaseo/client` and
`@getpaseo/protocol` 0.15.3. Tests use `node:test`.

**Global constraints:**

- Quiet only on positive evidence. A failed read, a missing label, an unknown
  sender or an unfound turn start delivers the alert as before.
- No new subscriptions or writes, and no live provider calls in tests.
- Reads are bounded: one canonical timeline read with a 5 s timeout, plus
  single-agent snapshot reads. A request's turn starter is cached per agent and
  turn ID, bounded by `LIMITS.attention`.
- Source files stay below 500 lines. Tests use synthetic identifiers only.

## Files

- Create `src/attention-quieting.ts`. It owns the label rules, Bot liveness, the
  turn-start evidence and the quiet decision.
- Modify `src/official-client.ts`. It reads turn starts and agents for the
  decision, and gates `emitRequest` and the terminal emit.
- Create `tests/attention-quieting.test.ts` for the decision table and the
  evidence parsing.
- Modify `docs/STATE.md` and `CHANGELOG.md` under Unreleased.

## Task 1: Quiet decision (test first)

**Produces:**

```ts
export type AttentionKind = 'finished' | 'question' | 'permission' | 'error';
export type TurnStarter = {turnId: string; by: 'user'} | {turnId: string; by: 'agent'; senderId: string};
export interface QuietReads {
  agent(agentId: string): Promise<AgentSnapshotPayload | null>; // null = not found; throws on failure
  turnStarter(agent: AgentSnapshotPayload): Promise<TurnStarter | null>; // null = no evidence
}
export function quietCandidate(agent: AgentSnapshotPayload): boolean;
export function isLiveBot(agent: AgentSnapshotPayload, now: number): boolean;
export function turnStarterFrom(entries: readonly {turnId?: string; item: unknown}[],
  window: {turnId?: string; wholeTurn: boolean; hasOlder: boolean}): TurnStarter | null;
export async function shouldQuiet(agent: AgentSnapshotPayload, kind: AttentionKind, reads: QuietReads, now?: number): Promise<boolean>;
```

Steps:

- [x] Write `tests/attention-quieting.test.ts`. It covers each row of the
  decision table:
  - a hidden child whose parent is missing, has the same workspace, or has an
    unknown workspace stays silent;
  - a child in a different known workspace is a root;
  - a managed turn started by its live Bot is silent for all four kinds;
  - a managed turn started by the user alerts;
  - a managed turn started by another agent alerts;
  - a dormant, archived or stopped managing Bot does not quiet the alert;
  - a live Bot's wake is silent for completion and error, and alerts for
    question and permission;
  - a Bot turn started by the user alerts;
  - a read that throws, or a missing turn start, alerts.

  The tests also cover `turnStarterFrom`:
  - a user message start;
  - an agent message start with its sender;
  - a turn ID given explicitly, and the latest turn otherwise;
  - entries without a turn ID are skipped;
  - an item page that may have cut the turn (first entry, `hasOlder`) gives no
    evidence;
  - a whole-turn page trusts its first entry.

  Dormancy uses `moremote.bot-dormancy-hours`, 24 hours by default, measured
  from `lastUserMessageAt` or else `createdAt`. An unparsable date means dormant.
- [x] Run `node --import tsx --test tests/attention-quieting.test.ts`. Expect it
  to fail with "module not found".
- [x] Implement `src/attention-quieting.ts`. Its label reads trim values, and an
  empty value reads as absent. This matches the app's Bot labels and sidebar
  workspace-root rule.
- [x] Run the test again and expect it to pass.

## Task 2: Gate the emits in `OfficialClient`

**Consumes:** `quietCandidate`, `shouldQuiet`, `turnStarterFrom`, `TurnStarter`.

Steps:

- [x] Add `private turnStarters = new Map<string, TurnStarter>()`. Clear it in
  `close()`.
- [x] Add `private async readTurnStarter(agent)`:
  - Use `agent.activeTurn?.turnId` as a cache key when present.
  - Read the canonical tail with a 5 s timeout. Read one whole turn
    (`wholeTurns: true, limit: 1`) when server info advertises
    `wholeTurnTimeline`, and 100 items otherwise.
  - Reject a mismatched agent, a stale cursor or a gap.
  - Pass the result to `turnStarterFrom` and cache positive results, bounded and
    evicting the oldest.
- [x] Add `private quiet(agent, kind)`. It calls `shouldQuiet` with reads backed by
  `sdk.fetchAgent` and `readTurnStarter`.
- [x] Gate `emitRequest`. Without a remembered agent, or when
  `quietCandidate(agent)` is false, emit synchronously as today. Otherwise emit
  only after `quiet` resolves false.
- [x] Gate the terminal emit in `readTerminal`. Record `terminalPublished` and
  the live-turn recovery as today, then skip the emit when `quiet` resolves true,
  so snapshot recovery does not retry it.
- [x] Run `npm test`. Existing wire and attention tests must pass unchanged,
  because their synthetic agents carry no labels.

## Task 3: Documentation and full check

- [x] Update `CHANGELOG.md` (Unreleased) and `docs/STATE.md`.
- [x] Run `npm run check`.
- [x] Commit with the message
  `Quiet attention for hidden children and Bot-driven turns`.

## Verification beyond tests

On the owner's machine, run a read-only probe against the local daemon. It
shows that the canonical whole-turn tail starts a Bot-started turn with an
`agent_message` that carries the sender, and starts an owner turn with a
`user_message`. The probe was run on 2026-12-13 against Paseo 0.21.x.

Physical notification checks need a published companion, and publishing needs
the owner's explicit order.

## Review

A read-only Codex review of `26f9578` found seven defects. Each now has a
regression test that fails on `26f9578`:

- An untagged newest entry is unknown ownership, not the older tagged turn.
- Only the exact agent ID counts; the daemon also resolves titles and prefixes.
- Bot liveness uses the clock after the reads.
- The terminal decision runs while its read is still fenced, so a newer
  snapshot or event retires it.
- The turn read must describe the alert's turn: the terminal snapshot must
  still match, and a request's active turn must be unchanged.
- A pending request keeps the decision from the turn it was first seen in.
- Turn reads share the two preview slots.

The re-review of `048879e` found five more. Each has a regression test that
fails on `048879e`:

- The turn snapshot is checked before a gap, so an obsolete error is retired.
- A request without a turn identity is not bound to a turn read and alerts.
- Every pending request is decided when first observed, not when emitted.
- A resolved request clears its decision; a reused ID is decided again.
- After close, a pending decision never reads the closed journal.

Not changed: request-target alias resolution predates this work; a question
answered during its read alerts as it did before; a request keeps the
decision of its own turn even if the Bot later goes dormant.
