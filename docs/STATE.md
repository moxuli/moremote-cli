# Project state

Unreleased, 2026-12-25. [Self-started turns](decisions/0006-self-started-turns.md): the
owner's finished turn alerts while work is awaited, a self-started one only when it is the
last. After review, one record per finished turn decides instead of shared state per
conversation; a silent finish survives reconnects. A second review added turns nobody
spoke in, finishes followed by a queued message, one alert across reconnects without a timeline
and the lock screen's final announcement. `npm run check` passed ten times in a row on 553ba1f:
463 tests, 462 passed, one Linux-only test skipped. Tests that start a process allow for a slow
start, and none starts the Paseo installed on the machine. No npm release.

Unreleased. [Host connection codes](specs/01-architecture.md#host-connection-codes)
combine the running daemon's relay with Tailscale and explicitly selected
LAN routes. LAN codes require an accepted Bonjour hostname and an anonymous
password challenge. The new read-only doctor command distinguishes active
password protection and relay configuration from unknown relay connectivity.
No new cloud API or migration is required.

2026-12-18 follow-up. Coalesce new terminal turns with alert acknowledgements and retry lost discovery separately. Two regression cases failed on 974257b and a third on the initial fix. `npm run check` passed type checking, all 381 tests and compilation. No npm release.

2026-12-18 candidate. Cache registration hints and encrypted interest across display changes. Honor pair sleep, monthly reset and rate-limit backoff without replaying actions. Typecheck and build passed. All 378 tests passed across the check and a targeted retry of five permission fixtures with umask 022. No package published.

The [event-driven delivery decision](decisions/0002-event-driven-delivery.md)
records why idle queue reads were removed, why notification actions open the
conversation, and why terminal activities can use an already verified title.

## Public 0.1.24 — 2026-12-21 UTC

[Release and verification](releases/v0.1.24.md) covers projectless workspaces on
Paseo 0.22, the 0.21 listener fallback and Windows elevation handling.

## Public 0.1.23 — 2026-12-21 UTC

[Release and verification](releases/v0.1.23.md) covers local owner IPC on
Paseo 0.22, legacy listener support and explicit authentication failures.

## Public 0.1.22 — 2026-12-19 UTC

[Release and verification](releases/v0.1.22.md): private host codes with
Tailscale and LAN routes, and verified local pairing readiness.

## Public 0.1.21 — 2026-12-17 UTC

[Release and verification](releases/v0.1.21.md): sub-agents never alert the
phone, in any workspace.

## Public 0.1.20 — 2026-12-16 UTC

[Release and verification](releases/v0.1.20.md): Paseo started by a login
service finds the user's tools again, and customized service definitions are
not overwritten. Next: a live Linux systemd user-session check.

## Public 0.1.19 — 2026-12-15 UTC

[Release and verification](releases/v0.1.19.md): Bot-started blockers get a
three-minute grace period instead of silence, and a Bot's own turns alert.
Next: a live two-host grace-period check and a physical phone check.

## Public 0.1.18 — 2026-12-13 UTC

[Release and verification](releases/v0.1.18.md): linked-host Bot turns stay
quiet, Paseo Desktop starts on Windows without a console window, and
`PASEO_HOME` matches Paseo. Next: a live Paseo Desktop install on Windows and
a physical phone check.

## Public 0.1.17 — 2026-12-13 UTC

[Release and verification](releases/v0.1.17.md) ships the
[quiet attention decision](decisions/0003-quiet-agent-driven-attention.md):
hidden children, Bot-started turns in managed conversations and Bot wake
completions no longer alert. Next: check on a physical phone with a managed
companion on 0.1.17.

## Public 0.1.16 — 2026-12-11 UTC

[Release and verification](releases/v0.1.16.md) covers launch ownership,
Windows sign-in, the tested artifact and installation evidence. The
[startup plan](plans/2026-12-12-paseo-startup.md) records the regression.
Two independent Codex review stages passed. The cross-provider attempt
timed out. npm initially returned 404 during propagation, then verified
against the original publication without another upload.

## Public 0.1.15 — 2026-11-27

Source `fd87d1c81b9146708a751bb0389f0cc38f25a33a` is public as
[`v0.1.15`](https://github.com/moxuli/moremote-cli/releases/tag/v0.1.15).
The isolated preflight passed 306 tests, typecheck, build, and packaged upgrade
and rollback. [Main CI](https://github.com/moxuli/moremote-cli/actions/runs/45939157676)
passed on macOS, Ubuntu, and Windows. The
[release run](https://github.com/moxuli/moremote-cli/actions/runs/45940189904)
published a 188,612-byte tarball. The anonymous npm and GitHub downloads matched
the prepared SHA256 `75195eed5ac404a6fcf19f7c43cdda65cd62b27357d0a262f476b7b6f45f8f70`.
The isolated CLI reported 0.1.15. The registry metadata became visible before
the tarball. Read-only retries verified the original publication after propagation.

Finished and failed Live Activities can show the verified conversation title
before workspace metadata arrives. The existing exact Paseo completion read also
repairs a missing title on the matching live row. An isolated runtime test
verified the first encrypted completion payload. Host activation and physical
ActivityKit display are separate acceptance checks.

## Public 0.1.14 — 2026-11-27

Source `c427ef1f3c3cad0b84d6b8ca506eb89808212763` is public as
[`v0.1.14`](https://github.com/moxuli/moremote-cli/releases/tag/v0.1.14).
The final local check passed 305 tests. The
[main CI run](https://github.com/moxuli/moremote-cli/actions/runs/45915875209)
passed on macOS, Ubuntu, and Windows, including packaged upgrade and rollback.
The [release run](https://github.com/moxuli/moremote-cli/actions/runs/45916816194)
published a 187,461-byte archive. An anonymous npm and GitHub readback matched
the local archive and checksum. The isolated installation reported 0.1.14.
The package SHA256 is
`a91e87627813d247e215156fcff316a0d63ca41a40692d44f3ac6b74585439f2`.
The first registry reads returned 404 during propagation. Verification retried
the same immutable release.

The companion publishes from Paseo observations without periodic command or
control queue reads. Production switched to the compatible Worker first.
Authenticated reads verified the active pair and encrypted Live Activity
registration on both production origins. The first Worker rollout briefly
returned a private catalog route error while the Durable Object adopted the
new code. The patched Worker returns a temporary failure in that case. The
released companion verifies and restores affected local pairings only after
the relay confirms the exact active pair. Physical notification delivery and
ActivityKit presentation are separate acceptance checks.

The existing managed macOS supervisor activated 0.1.14 and retained 0.1.13
for rollback. All three affected pairings returned to active. The running
companion passed its official read-only Paseo connection check and recorded a
fresh acknowledged Live Activity publication. A stale workstation npm manifest
blocked the first update attempt. The same exact update succeeded with a fresh
registry read.

## Public 0.1.13 — 2026-11-24

Source `c1e253b2003bbb6ad05b91315446e30fb50d5ea7` is public as
[`v0.1.13`](https://github.com/moxuli/moremote-cli/releases/tag/v0.1.13).
The [main CI run](https://github.com/moxuli/moremote-cli/actions/runs/45412373530)
passed on macOS, Ubuntu, and Windows, including packaged upgrade and rollback.
The [release run](https://github.com/moxuli/moremote-cli/actions/runs/45415204208)
published the tested archive. The independent receiver verified that the local,
npm, and GitHub archives match and installed the public package into an isolated
prefix, where the frontend reported 0.1.13. The 183,999-byte archive has SHA256
`57ec5befbbe77e40c7f14ac6725ad9eff0360b997cce56a8545f1fdcb264d89a`.
The first registry read returned 404 after the hosted publication. The same
version became readable without changing the tag or retrying publication.

Live Activity candidates can publish with a generic title while metadata is
unavailable. An already-verified Paseo terminal read can repair a stale row for
the same turn and subscription. Physical APNs delivery remains unverified.

## Public 0.1.12 — 2026-11-23

Source `b640610617175f0a6f56b5a8eeba88432f387a8e` is public as
[`v0.1.12`](https://github.com/moxuli/moremote-cli/releases/tag/v0.1.12).
The [main CI run](https://github.com/moxuli/moremote-cli/actions/runs/45191671652)
passed on macOS, Ubuntu, and Windows. The
[release run](https://github.com/moxuli/moremote-cli/actions/runs/45193765835)
published the tested artifact. The independent readback verified that the
locally prepared archive, npm tarball, and GitHub assets matched, and an
isolated installation reported 0.1.12. The 182,586-byte archive has SHA256
`964091a0c5e23219d4a3e7028f6d93968161399b7ab87ed31ea1da23b182d1cb`.
The first anonymous npm read returned 404 after the publish receipt. Readback
succeeded after registry propagation.

This release repairs supported existing Windows login tasks when the updated
runtime next runs and separates local Paseo recovery from cloud delays.
The packaged upgrade and rollback smoke passed in isolation. Host-specific
activation still depends on the existing service configuration.

## Earlier releases

See [archived state](journal/2026-12.md) for releases through 0.1.9 and
older verification records.
