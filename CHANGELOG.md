# Changelog

## Unreleased

## 0.1.26 — 2026-12-31

- Show elapsed time for running turns in Live Activities when the computer knows the start. A follow-up in the same turn keeps the original time without extra cloud requests.
- Clear the earlier timer when an automatic turn starts and settles between display updates.

## 0.1.25 — 2026-12-25

- Notify when a reply to your own message finishes, even while sub-agents still run or another turn starts right after it. Such a finish could be missed before.
- Stay silent for turns a conversation starts itself while it still waits for sub-agents, background commands or a heartbeat, then notify once when nothing is left.
- Replace a conversation's older pending notification with the newer one. A new turn no longer withdraws a reply's notification before it was sent; reading the conversation still does.
- Notify when a reply to your message is directly followed by a queued message, and never for a notice or report without a reply.
- Announce the last finish on the lock screen once it is certain that nothing else follows.
- Notify of an error at once, even while the previous reply is still being read, and notify once per reply after a reconnect.

## 0.1.24 — 2026-12-22

- Notify for conversations in workspaces without a project. Paseo 0.22 hides them from clients that do not opt in; the companion now opts in and uses the official 0.22.2 client.
- Connect to Paseo 0.22 through its private owner socket. Paseo 0.21 and earlier keep the previous listener with their local credential or password.
- Ask once for Windows notification permission during setup or a managed upgrade when the local Paseo worker is elevated. Preserve limited tasks on refusal and expose permission state to clients. An elevated companion never starts Paseo itself.
- Explain owner socket access failures in runtime status and connection diagnostics, including Windows privilege mismatches.

## 0.1.23 — 2026-12-21

- Restore local notification delivery after upgrading to Paseo 0.22. The companion uses the private owner socket by default and keeps the previous listener for older daemons.
- Report Paseo authentication failures, the active transport and event subscription readiness in runtime status.

## 0.1.22 — 2026-12-19

- Diagnose whether this computer is ready for local pairing without revealing pairing material, and accept local-only Bonjour aliases alongside a verified private listener.

- Check the Bonjour hostname and password challenge before issuing a LAN code. A refused WebSocket upgrade now explains how to allow the computer's name in Paseo.

- Show one private Paseo host QR and link with available Tailscale routes and an optional LAN hostname. The app verifies direct routes against a private, 15-minute address record. Manual notification pairing is unchanged.

- Coalesce late Live Activity discovery with the completion alert. Ignore churn in older finished conversations when deciding whether to recheck a missing registration.

- Cache registration hints and encrypted interest across display changes. Honor pair sleep, monthly reset and rate-limit backoff without replaying actions.

## 0.1.21 — 2026-12-18

- Never alert for a sub-agent, including one running in its own workspace: a conversation another agent created reports to that agent, so its completion, error, question and permission no longer reach the phone. A Bot's helper still reaches the owner through the Bot's rules.

## 0.1.20 — 2026-12-16

- Recover user-installed commands when a login service starts Paseo. Keep the Windows sign-in PATH and recognize its case variants.
- Refuse to overwrite customized service definitions during setup or reinstallation.

## 0.1.19 — 2026-12-15

- Give a live MoRemote Bot three minutes to handle a question, permission or error in a turn it started, in a conversation it manages or a hidden helper it delegated to. If the blocker is still there, the alert is delivered. While the Bot is itself waiting on its owner, the alert is held until the Bot is free or the blocker is handled, and is always delivered before it would expire. The grace period is counted from the first time the companion deferred it, across reconnects and restarts. Completions of such turns stay quiet.
- Alert for a Bot's own wake turns again, completion and error included: the completion is the Bot's summary. A Bot in error no longer counts as live, so alerts from the work it manages are delivered at once.
- Count a turn as the owner's when the owner wrote anywhere in it, not only when they started it.

## 0.1.18 — 2026-12-13

- Quiet turns a live MoRemote Bot on another host started in a conversation it manages here. The Bot is confirmed through this host's own Paseo link to that host, and the turn must name that host as its sender's. Without such a link, or when the host does not answer, the alert is delivered as before.
- Start Paseo on Windows machines that have only Paseo Desktop: its `paseo.cmd` launcher (or the app's own shim) now leads to the app's runner, started directly with no console window.
- Read `PASEO_HOME` exactly as Paseo does: only `~` and a leading `~/` mean the home directory.
- Check every child process call, launchers in `bin/` included, for a hidden window on Windows.

## 0.1.17 — 2026-12-13

- Skip notifications for child conversations hidden from the sidebar. Skip completion, error, question and permission alerts for turns a live MoRemote Bot started in a conversation it manages, and completion and error alerts for a Bot's own wake turns. Turns the owner starts alert as before. Failed reads, missing labels and older Paseo daemons keep alerting.

## 0.1.16 — 2026-12-12

- Keep local Paseo startup at companion launch. After startup, reconnect without racing a daemon upgrade or undoing an intentional stop. Use a host service for full supervisor replacement.
- Set `configure --paseo-startup external` to leave startup entirely to a host service, including at login. The effective mode appears in status. The runtime diagnostic `paseoStartup` replaces `paseoWatchdog`.
- Start the Windows sign-in companion without a visible console. Migrate enabled owned stock tasks in place while preserving their retained Node entry and failure recovery.

## 0.1.15 — 2026-11-27

- Keep the conversation name on finished and failed Live Activities when workspace metadata is still unavailable. Recover a missing title from the same verified Paseo completion read used by notifications.

## 0.1.14 — 2026-11-27

- Deliver notifications and encrypted Live Activity updates from local Paseo observations. Idle paired hosts no longer read cloud command or control queues.
- Look up a Live Activity registration only when there is delivery work. Pair-scoped quota pauses leave other paired devices available.
- Route notification actions to the conversation on the phone. Preserve receipt reconciliation for operations already attempted by previous versions.
- Keep active pairings through transient catalog errors and recover affected pairings from the November 27 rollout after a verified relay status read.

## 0.1.13 — 2026-11-24

- Keep Live Activity completion updates flowing when workspace titles are unavailable. Show a generic title until the verified name arrives.
- Recover a missed Live Activity turn update from the companion's existing verified Paseo completion read, with turn and subscription checks.

## 0.1.12 — 2026-11-23

- Allow the Windows sign-in task to start and continue on battery and retry abnormal exits. Repair the original defaults on an existing enabled owned task when the updated runtime next runs.
- Keep local Paseo recovery independent of cloud request delays and rate limits while preserving revocation and dispatch ordering.

## 0.1.11 — 2026-11-23

- Retire stale unrevoked `automaticClientId` pairings for the same `(clientId, daemonServerId)` and issue a best-effort relay `DELETE /v1/pairs/:pairId` when a fresh authenticated local-enrollment request arrives (`src/local-enrollment.ts`, `src/cloud-client.ts`), unblocking phone re-enablement when a prior disable/re-pair left an active server pairing and stopping stale unencrypted push alerts.

## 0.1.10 — 2026-11-22

- Add a local Paseo autostart and crash-recovery watchdog inside `runRuntime` (`src/paseo-watchdog.ts`) when configured without an explicit `--target` against an initialized local `paseoHome` (fail-closed identity/ownership checks on `server-id` and config files, `.npmrc` prefix + node-sibling resolution without `cmd.exe` shell wrappers, 4-second restart grace window, pre-boot PID reuse detection, and exponential backoff).
- Isolate Paseo daemon lifecycle from companion stop/uninstall via `KillMode=process` and `systemd-run --user --scope` on Linux and `AbandonProcessGroup` on macOS, and attempt non-interactive `loginctl --no-ask-password enable-linger` during Linux `installService` with visible guidance if denied.
- Add a CLI release operator with exact-source CI preflight, authorized tag
  publication and independent GitHub/npm artifact verification.

## 0.1.9 — 2026-11-19

- Emit `agent.attention` notifications immediately for interactive AI permission/question requests (including multi-choice prompts) without requiring a turn transition, preventing missed APNs notifications on prompt waits.
- Raise the serialized permission request projection cap from 8 KiB to 24 KiB to align with the iOS client's structured question/choice payload budget while staying bounded.
- Add a 15-second ungated grace window after an interactive permission request is opened so transient client presence states never suppress urgent user-input alerts without adding Cloudflare Worker polling traffic.

## 0.1.8 — 2026-11-15

- Resolve encrypted Live Activity titles from exact phone-provided source hints and current official workspace metadata. Keep imported/shared-root conversations on their own fresh agent titles; unknown publication retries retain their original bytes.
- Keep unready or recovering workspace metadata distinct from an explicit cleared title. Preserve notification delivery, bound exact target reads, fence cross-subscription ordering and retain the legacy broad subscription slot.
- Advertise bounded title-hint support in a separate private activity capability file, tied to the existing enrollment descriptor instance and expiry. Preserve the strict legacy descriptor and managed rollback discovery layout.
- Reopen private text reads when POSIX pathname lookup reports an inode retired by atomic replacement. Require a different, strictly owned replacement within the existing bounded read; preserve hardlink, symlink, mode, mutation and write-path refusal.
- Validate the final candidate with279complete tests,36resource regressions,24focused title regressions, typecheck/build and actual packaged upgrade/rollback. Preserve existing runtime deadlines and retain initial failed-check evidence in the local acceptance journal.

## 0.1.7 — 2026-11-15

- Pin ws8.21.0 to include upstream memory-exhaustion and uninitialized-close-memory fixes; retain Node24.13.0 and the exact official Paseo SDK versions.

- Add optional endpoint-encrypted informative task alerts (session, computer and current content), passive rolling-version support and native-service-compatible mutable payloads; preserve original routes/actions, immutable retries and expiry/revocation.

- Share semantic notification and optional encrypted remote Live Activity updates in one bounded event publication. Keep unchanged observations local, preserve independent immutable retries, and use a narrow phone-authorized directory interest. Widgets stay direct Paseo clients; no push-to-start is added.

## 0.1.6 — 2026-11-14

- Use `https://api.moremote.moxuli.com` as the shared default for new setup, discovery and expert pairing only when no origin is configured. Preserve saved Pages/custom origins, per-phone authority and exact pending enrollment bytes; keep both domains directly available on the same notification backend. The custom domain is active with independently verified DNS, TLS and direct API routing; the old Pages origin remains available.
- Isolate CLI and onboarding fixtures from native service managers, so an existing host registration cannot affect synthetic default-origin acceptance.

## 0.1.5 — 2026-11-14

- Limit Cloudflare to notifications and their explicit reply/approval/control lifecycle. Remove activity/widget registration, discovery, dedicated provider delivery and general directory/usage publication; retain immutable uncertain-action receipts.
- Preserve notification reply/approval execution, exact request-instance validation and3s control/outcome acquisition across all surface removals.
- Deduplicate semantic notification hydration, preserve all accepted current requests across bounded local discovery and renew only pending forms; unchanged idle samples perform no state upload.

## 0.1.4 — 2026-11-13

- Notify current questions/approvals using their stable occurrence clock, independently of an older task-completion timestamp. Fence delayed queries after request resolution/replacement so retired approvals cannot reappear with new authority or notifications.
- Keep request observation under the official adapter's journal ownership, validate the returned source before binding, and retain exact occurrence identity through delayed notification queues.
- Reject observed in-place content mutation even when followed by an otherwise valid atomic replacement. Exercise actual Windows open-handle replacement refusal and post-close replacement without relaxing resource checks.

- Read complete owned private config snapshots across normal atomic replacement with bounded reopen attempts; retain no-follow, owner/mode/link/size/encoding checks and rejection of in-place changes.

- Activate pending endpoints before requesting active-only control routes; verify official identity, original expiry and revocation first, then require fresh controls in the following cycle before any command or state publication.

- Refuse duplicate `run` before any config rewrite; initialize fresh runtime config only after ownership. Keep setup's load/authenticate/save under the same cross-process ownership after package preparation, so a concurrent run cannot lose newer endpoint state. Unify config readers/writers at524288bytes and reject oversize serialized writes without replacing state.
- Make `setup` reachable through a new capability-aware frontend when retained public0.1.2 lacks it; explicitly select verified exact-current enrollment-capable owned runtime/bootstrap while preserving pairs/custom origin/update opt-out. Unavailable current packages fail without reporting enabled.
- Bound automatic enrollment to one optional cloud-create attempt per cycle with an independent3s abort deadline, retaining original durable retry bytes and existing phone control cadence.
- Add explicit `setup --yes` and private single-pairing discovery over the already authenticated official file channel; ordinary users no longer scan or paste a second enhancement offer. Preserve custom origins, existing pairs/revocation and managed-update opt-out.
- Persist bounded immutable request fingerprints, original per-phone offers and exact cloud-create bytes before I/O; resume identical requests across ownership-safe restarts, remove private responses on activation/expiry, and keep checks/status passive. Source-checkout setup binds its current owned frontend instead of downloading an older public runtime.
- Make explicit `pair` the cloud opt-in and default to the production endpoint only when no origin is configured; reuse existing official local discovery without changing custom targets, per-phone authority or service installation.
- Include genuine provider and creation time with last-user time in encrypted task snapshots and meaningful widget fingerprints; retain absent user recency rather than using assistant updates.

## 0.1.2 — 2026-11-12

- Add optional encrypted per-task activity interests/state and keyed meaningful-change widget reload fingerprints; existing official-only and scoped-command behavior remains independent.
- Bound activity work in an owned cancellation-aware lane without blocking commands/controls; renew acknowledged ongoing measurements before expiry, retain unknown immutable retries, and preserve terminal recovery under validated normal-only quota pauses.
- Document registration expiry/non-resurrection, exact pre-transport provider fences and pending native/live APNs acceptance. Publish0.1.2 through the approved existing tag workflow; production device delivery remains a separate gate.
- Preserve request-bound attention until that exact official request is resolved or retired; bind notice identity to its occurrence so reconnect/replacement cannot strand a still-pending question.
- Derive completion/error notice identity from the canonical official attention timestamp, not the raw broadcast clock. Bound hydration to one in-flight read plus one latest event per agent and fence stale replies without letting an older observation cancel a newer terminal event.
- Correct managed shutdown when native service removal closes IPC during graceful drain: wait for supervisor/runtime ownership retirement instead of reporting a spurious control-channel failure. Preserve strict unmanaged/malformed-response errors and never replay an uncertain stop.
- Extend real packaged-upgrade acceptance to verify failed-candidate startup rollback, retained bootstrap/previous versions, durable failure state and clean shutdown through the production updater/supervisor.
- Recognize canonical parent-path aliases for exact owned launchd/systemd registration files, including macOS `/tmp`→`/private/tmp`, without accepting leaf symlinks, distinct files or foreign registrations.
- Preserve BOM-free Windows ownership XML for retained public0.1.1 readers; supply Task Scheduler's required UTF-16LE BOM only in a private transient import copy, removed before runtime startup and on registration failure. Retain exact ownership and malformed-encoding rejection.
- Complete isolated native Linux systemd and Windows Task Scheduler activation, failed-start rollback, stop and uninstall acceptance using packaged QA bytes; this does not publish a new release or exercise production cloud delivery.
- Verify immutable public npm/GitHub artifact equality and actual public0.1.1→0.1.2 normal background discovery/download/activation, retained bootstrap/frontend and clean owned stop without a service, real official connection or cloud operation.

## 0.1.1 — 2026-11-10

- Fix real Windows named-pipe request/response delivery using bounded frames without prematurely half-closing the channel; retain authentication, absolute deadlines and owned cleanup.
- Preserve control during mixed-version activation/rollback using explicit owned runtime transport facts, not timeout-based operation replay.
- Reuse the preexisting selected-repository organization secret for tag releases, with publishing credentials confined to the publish step. First0.1.0 npm publication is independently installable; no new token or mandatory browser trust setup.

## 0.1.0 — 2026-11-10

- Completed the owner-approved identity cutover (2026-11-10): MoRemote CLI, repository/command `moremote-cli`, public npm `@moxuli/moremote`, entry `bin/moremote-cli.js`, `MOREMOTE_CLI_HOME`, platform state `MoRemoteCLI`/`moremote-cli`, and separately owned CLI service/runtime identities. No compatibility alias or automatic old-state adoption; protocol/crypto/app identities remain unchanged.
- Optional Node24 companion using pinned official Paseo client/protocol0.15.3 without modifying the official daemon or iOS vector floor.
- Local per-phone endpoint-root QR enrollment, one-use proof activation and standalone HKDF/AES-GCM contract/reference fixture.
- Bounded encrypted state/attention, scoped send/current question/approval operations, FULL-sync SQLite dispatch journal and truthful acceptance/resolution/unknown receipts without automatic mutation replay.
- Endpoint-authenticated control tombstones/immutable acknowledgements, exact request occurrence bindings, native question codec validation, original-offer activation expiry, monotonic receipt revisions, post-expiry/revoke minimal receipt audit and authoritative attention invalidation.
- Explicit portable foreground/lifecycle commands and independently owned per-user launchd/systemd/Windows logon-task adapters.
- Apache-2.0, standalone contributor/docs surface, test-first behavioral checks. Verification and external native/cloud/APNs/release gates remain recorded in docs/STATE.md.
- Retained upstream release LICENSE and immutable0.15.3 source provenance, independent bearer/envelope vectors, real SDK WebSocket send/permission/no-presence/lost-ack consumers and foreign-data lifecycle guards.
- Recheck execution/control authority and original enrollment deadlines after asynchronous authentication/preflight, with deterministic default-clock boundary regressions.
- Exercise both real SDK owned/legacy subscription negotiation paths; verify consumed daemon identity and attention independently of the legacy status-event wire filter.
- Independent-review repairs: latest-child retired-key cleanup, bounded safe tombstones, read-only stale projection, final occurrence race guards, retained resolution evidence and isolated receipt failures.
- Resource-level no-follow ownership, companion SQLite identity, authenticated socket provenance, immutable managed versions and truthful unknown service-manager state.
- Guard attention queue insertion against request retirement during cryptography, preventing stale notifications from appearing after authoritative invalidation.
- Carry explicit standalone03/04 historical first-upload rules for immutable minimal receipts within original child audit retention, without relaxing action expiry.
- Validate wire timeline evidence fixtures with pinned official schemas and canonical startSeq/endSeq ranges, preserving both negative and positive reconciliation assertions.
- Make wire-fixture failure cleanup independent of release RPCs: validate complete responses, echo release subscription IDs, cancel timers, and close every tracked SDK/socket/server/database through bounded teardown.
- Locally verified compiled CLI and native production Kit enrollment through actual Pages/Worker/SQLite, immutable command rejection, durable endpoint revocation and retained authenticated audit; production notification delivery remains separately gated.
- Keep subprocess privacy regressions focused on leaked private bytes and failure outcomes rather than incidental Node warning wording.
- Publish each measured encrypted snapshot once after an exact lost-ack retry; stop repeated active-pair reads and acknowledged receipt uploads without delaying ordinary command/control acquisition.
- Fence relay-retired pairs locally without forging an endpoint revoke receipt; end automatic recovery at original retained-child deadlines.
- Honor validated HTTP429/503 Retry-After deadlines for at most24hours per origin, without renewing operation authority or automatically replaying uncertain mutations.
- Fence the origin through the remainder of a paused runtime cycle even if the deadline expires during a slow SDK snapshot; reacquire controls before resuming publication/recovery/command work. Keep unrelated origins independent.
- Default-on private managed updates for installed packages: immutable exact scoped prefixes, retained service bootstrap, persisted bounded discovery, independent opt-out, storage/wire compatibility gate, cycle-safe IPC handoff, startup rollback and failed-candidate suppression.
- Add portable CI/real packaged-upgrade acceptance and tag-validated deterministic npm artifacts/provenance and public GitHub Releases. Reuse the owner's existing selected-repository organization publishing secret only in the publish step; no new token or web-only trusted-publisher setup is required.
- Compare canonical frontend entry paths to prevent recursive selected-CLI respawn through parent-directory aliases (including macOS `/tmp` → `/private/tmp`). Packaged-upgrade acceptance covers an explicit parent symlink/junction, bounded stages, owned-process teardown and preserved failure evidence.
- Release runtime control ownership and SQLite handles on journal initialization failure; propagate delegated termination and parent IPC loss through supervisor shutdown; allow stable upgrades from explicit prereleases; pin both default and scoped npm registries against inherited scope overrides.
- Await positive initialized-runtime IPC readiness instead of probing unpublished socket stages; make truncated/empty control responses explicit, preserving strict foreign-resource checks and requiring observed owner retirement before reporting absence.
