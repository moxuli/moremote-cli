# 01 — MoRemote CLI architecture

**Status:** owner-approved notification/scoped-delivery iteration; implementation source pending independent verification
**Date:** 2026-11-10

## Purpose and boundaries

MoRemote CLI (`moremote-cli`) is the optional open-source enhancement layer for MoRemote.
It consumes official Paseo interfaces. The companion can start an absent
local supervisor at companion startup. Operators with an existing service
manager can delegate startup entirely to that manager. Paseo owns relay
reconnection and worker crash recovery. Once the supervisor is present, the
companion reconnects as a client and leaves the process alone. The official
daemon continues owning agents, sessions, tools and approvals. Baseline MoRemote
works without this companion.

This repository must build and run independently of the app repository, any
private automation workspace or a developer's personal machine configuration.
Documentation uses synthetic identifiers and credentials only.

The owner approved the full identity cutover on 2026-11-10. Repository, npm
package, executable, client/runtime ownership and managed-package identities
move together; no legacy alias or old-state adoption is provided. Configuration
and service names are listed in the configuration registry. Protocol role
`companionHello`, cryptographic salt/envelope schema, APNs categories and the
app/Keychain identities are deliberately preserved. Earlier local acceptance
predates the rename; STATE records fresh renamed-tree verification separately.

## Runtime

A missing relay route does not retire a pairing. A status read must confirm
revocation, expiry or the catalog's explicit `pair_not_found`. On startup
version 0.1.14 also checks local retirements from the November 27 rollout
window on the managed origins. It restores the original pairing only when the
relay confirms the exact active pair and the local daemon, revocation journal
and newer enrollment checks permit it.

Use TypeScript on the supported Node 24 line, matching official upstream client
interfaces and avoiding a second host-protocol implementation where the SDK is
usable. Pin dependencies and test the explicit upstream compatibility range.
Support macOS, Windows and Linux through one program with platform adapters for
background-service registration; no separately maintained shell/batch products.

Foreground `run` is a first-class entry point. Installation and service enablement
are explicit, reversible operations; building or testing cannot register a service.
The program remains inspectable and never needs administrator access for ordinary
per-user operation.

## Components

- **Official adapter:** authenticated local daemon connection, bounded local notification discovery
  and authoritative event subscriptions; no fake user focus/read acknowledgements.
- **Attention projection:** completion, pending question/approval and supported
  errors from typed evidence; no prose classifiers or fabricated progress/usage.
- **Cloud transport:** separately authenticated registration, bounded retry and
  encrypted short-lived operations. Official access credentials never leave host.
- **Action executor:** explicit allowlisted message/question/approval actions,
  checked against current authoritative target before execution.
- **Durable local receipts:** operation identity and execution outcomes survive
  process restarts. An uncertain daemon write is never blindly resent.
- **Lifecycle/diagnostics:** check, configure, run, status, stop, update, uninstall;
  only companion-owned resources may be changed or removed.

### Local Paseo transport

The runtime, setup, connection check and local host diagnostics share one
connection selector. An explicit target stays explicit. Otherwise use the
published owner IPC endpoint (private Unix socket or Windows named pipe).
A matching live worker record supports upgrades under an older supervisor.
Only missing owner advertisements permit legacy listener discovery. A
failed owner connection retries discovery without forwarding credentials.
The daemon identity pin and explicit event subscription still gate readiness.

Runtime status reports `paseoTransport` (owner-ipc, listener, explicit or null)
and `eventSubscriptionReady`. A rejected password handshake enters
`authentication-failed` with `PASEO_PASSWORD_REQUIRED` or
`PASEO_INCORRECT_PASSWORD`. Bounded reconnects re-read the endpoint.

An operating system denial (`EPERM` or `EACCES`) while opening owner IPC
sets stage `access-denied`, code `PASEO_OWNER_IPC_ACCESS_DENIED` and a
fixed permission hint. The hint clears on recovery. It never includes the
socket path or system error text. Other failures keep their existing handling.
No privilege change or transport fallback occurs during diagnosis.

## Pairing and privacy

Pair the phone through an expiring one-use offer that pins a separate per-phone
endpoint key out of band. The existing official pairing credential
is not a cloud login or companion enrollment token. Each paired phone has a
separate identity and can be revoked without replacing official credentials.

End-to-end encryption keys remain at endpoints. The service can route ciphertext,
not decrypt messages or authorize arbitrary commands. Pairing/transport details
and byte-level cryptographic vectors belong in the reviewed shared protocol
contract; no homemade cryptographic primitive is permitted.

Never log complete pairing links, user prompts, tool output, filesystem paths,
model credentials or private keys. A redacted diagnostic is explicit and includes
versions, capabilities, connection stages and error codes, not hidden user data.

### Host connection codes

The read-only command `doctor --json` checks the same identity-pinned local
SDK target as host-code. It reports booleans or null when unavailable, never
pairing data, host names, credentials or raw SDK errors. Relay configuration
and live connectivity are distinct. With explicit --lan it reuses the LAN
challenge probe after confirming password protection, without writing routes.

The private terminal command `host-code` reads the local daemon's status
and pairing offer on a single official SDK connection. The authenticated
server identity, any saved identity pin, status identity and offer identity
must agree. Only an affirmative live password status permits code generation.
No notification enrollment or credential upload occurs. For direct routes
the command atomically replaces a private address list at
`~/.moremote/host-code-routes.json` with v=1, serverId, issuedAtMs and direct.
This non-secret record has no key, password or pairing link. The phone must
read it over the authenticated daemon session, require the same server identity
and route list, and accept it only for 15 minutes. Single-relay offers do not
depend on this file.

The QR encodes the same HTTPS URL as the accompanying link. Its `#offer=`
fragment contains unpadded base64url UTF-8 JSON. The standard Paseo v2 fields
are preserved, including the security floor. An optional `direct` array adds
up to eight unique routes with `host`, integer `port` and boolean `useTLS`.
A reader using only the upstream schema retains the relay. The link has no
password and is still a reusable credential, with no cloud enrollment expiry.

Discover active Tailscale IPv4 endpoints or a matching HTTPS Serve root
handler for this device on port 443. Require one if requested. Include
a Bonjour hostname ending in `.local` only with explicit LAN opt-in and
only for an active RFC 1918 listener. Never embed a fixed LAN address.
Skip waiting listeners. Require an active RFC 1918 address among the
Bonjour answers. Ignore extra loopback or link-local results only if those
addresses are assigned to this machine. Reject every foreign address and
other non-private result. Never use the ignored addresses for a probe.
For each advertised LAN port, pin a credential-free WebSocket
probe to a resolved listener from the same authenticated daemon status.
Present the exact Bonjour authority, refuse redirects, and require a valid
upgrade followed by a Paseo password challenge. Any failure prevents
publication. The anonymous challenge contains no authenticated daemon ID.
The phone still verifies reachability and identity.

## Event-driven cloud delivery

During steady-state idle, the companion makes no Cloudflare calls to look for
commands, controls, or Live Activities. It observes the local Paseo directory
and sends changes in the projected display state. An active activity can also
renew its bounded freshness. Registration is resolved only when there is
notification or activity delivery work. New notifications open the conversation
in the phone app. The managed relay rejects retired command/control queue
list reads. The companion retains read-only reconciliation and immutable
receipts for work previously attempted. See the [delivery decision](../decisions/0002-event-driven-delivery.md).

## Quiet attention for agent-driven work

The phone is not alerted about work it would not show. A MoRemote Bot gets a
grace period for the work it handles. The
[quiet attention decision](../decisions/0003-quiet-agent-driven-attention.md)
and the [grace period decision](../decisions/0004-bot-grace-period-attention.md)
define these rules:

- A delegated conversation alerts only when the phone lists it as a workspace
  root. A hidden helper of a Bot is the exception for its blockers.
- In a turn the managing live Bot started, completion does not alert. A
  question, permission or error waits three minutes, then alerts if it is still
  there. While the Bot waits on its owner, it is held until the Bot is free.
- A Bot's own conversation always alerts. A Bot in error is not live.

Who started a turn comes from the turn's first timeline entry: a user message,
or an agent message and its sender. A user message anywhere in the turn makes it
the owner's. Missing evidence never holds an alert back. Dropped occurrences are
never queued. Deferred ones wait in the journal with a `notBefore` time measured
from when the subject was first deferred, so restarts do not extend the wait. The
wire format, relay and app are unchanged.

## Finished turns

A turn the owner spoke in alerts when it finishes. A turn the conversation started
itself is silent while work is awaited, and the last one alerts once. A newer alert
supersedes the conversation's older ones. The [self-started turn
decision](../decisions/0006-self-started-turns.md) lists the facts and limits.

The live directory reports a finish at once. The daemon's attention event and the
30-second snapshot remain fallbacks. All three report to one record per turn, which
alone decides, so each turn yields at most one alert, also across reconnects. Errors
and requests alert on their own path.

## Action semantics for legacy deliveries

A command targets one paired computer, one official conversation and, for a
reply/approval, one currently pending request. Identity, expiry and exact content
are immutable across transport retries. Receipts distinguish cloud acceptance,
companion delivery, official acceptance, failure, expiry, cancellation and unknown
outcome. Do not promise exactly-once execution if the upstream interface cannot
establish it. No arbitrary shell, generic RPC or background approval automation.

Revocation prevents new execution when observed before the irrevocable execution
boundary; it cannot roll back an already accepted official action. Restart,
network loss and reconnect preserve identities and do not replay historical
attention as fresh notifications.

## User transparency

Users can inspect what runs at login, cloud destination, enabled features,
registered phones and data egress. Disabling cloud stops its transport without
breaking the official daemon. Stop/uninstall do not remove chat history, official
configuration, model credentials or unrelated services. Update offers state the
source/version and require an explicit action.

## Verification and release boundary

Core parsing, attention, crypto contracts and action/receipt transitions are
behavior-tested before implementation. Integration uses isolated official test
daemons and synthetic sessions, never a user's existing work conversation.

Real push requires a separately deployed service and Apple configuration. Local
protocol acceptance is not APNs delivery, physical battery behavior or a tested
background-service installer on another OS. No package publication, public Git
repository, automatic installer execution or production service registration is
implied by implementation approval. The owner selected Apache-2.0; public
publication remains separately authorized.

## Notification-only cloud boundary — November 14

The optional companion publishes only current question/approval forms and their
exact occurrence bindings. It does not request provider usage or upload a conversation directory. A current
alert may carry its bounded title, host label and excerpt only inside the optional
endpoint-encrypted preview described in02. Accepted source reads
retain pending requests outside the bounded recent discovery page; stale reads
and resolved/replaced occurrences cannot restore them. Publication changes are
deduplicated; only pending hydration renews near expiry, and one empty publication
clears the last resolved request. Unknown acknowledgements retain immutable bytes.
No activity interests, WidgetKit registrations or dedicated surface APNs calls
remain. Notification control, explicit reply/approval execution, immutable action
journals and outcome reconciliation retain their original safeguards.

## Optional activity title provenance

An active phone activity separately owns bounded official agent and workspace
read subscriptions. The phone may authorize an exact agent/workspace title source;
the companion resolves current official text, never a cached phone title. Missing
provenance cannot be inferred from a partial recent directory. Visible shared roots
deny workspace projection; managed children do not count as independent roots.
Workspace updates enter the existing semantic event fingerprint, not another
Worker poll. When workspace metadata is unavailable, a terminal activity uses
its verified conversation title if present. Other phases keep their existing
generic fallback while waiting for workspace metadata. Explicit empty official
workspace titles fall back to conversation text.
Same-daemon read recovery retains confirmed names until new authority arrives.
Disabling releases every read interest.

A terminal occurrence verified by the existing exact official attention read
can repair a stale running row on the same live subscription. The row must
still represent the turn captured before the read, with matching identity and
clocks. The read may also fill a missing title on a matching terminal row, or
carry it through recovery of a missed terminal upsert. A newer turn, a newer
snapshot, a nonblank live title, or a replacement subscription takes precedence.
Title repair uses the existing read and keeps the same publication occurrence.
