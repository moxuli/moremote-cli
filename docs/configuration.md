# Configuration registry

## Local ownership

`status`, `check --connect` and `doctor --json` report
`PASEO_OWNER_IPC_ACCESS_DENIED` when the operating system refuses access
to the Paseo owner socket. Check the background task's own privilege level.
Checks never trigger elevation. On Windows, setup and managed activation
can request UAC consent for an elevated local worker. The private
`managed/windows-notification-permission.json` stores an attempt identifier,
time and decision. It contains no passwords or phone data. No daemon settings
are written. Both CLI and live control status expose `notificationPermission`.
Use its bounded state (ordinary, unknown, required, pending, declined, failed,
granted or ready) and code for localization. When setup was refused before
the first service installation only CLI status is available.

Config schema1 lives in config.json beneath the companion state directory. It contains a distinct persisted clientId, explicit target (optional), paseoHome, apiOrigin (optional), allowLoopbackHttp, cloudEnabled, pinned daemonServerId, and at most16 independent per-phone pair records. Pair root keys and relay host capabilities are endpoint secrets. API target/official credentials remain private local configuration; diagnostics redact the target and home. config is atomic-replaced and flushed before activation. journal.sqlite uses WAL and synchronous=FULL. runtime.lock/runtime.json/runtime.sock are companion-only control resources; stop authenticates the local IPC request, never kills a PID supplied by a stale file.
Existing resource ownership is checked before mutation, not inferred from filenames. SQLite application_id remains 0x4d524331 (MRC1, MoRemote CLI v1); the journal schema is unchanged. Read it through an immutable read-only probe before opening a writer; foreign/unmarked databases are rejected, never migrated/adopted. Unreleased development databases without that identity require a fresh temporary CLI state directory, not changes to official data. Runtime locks/records carry versioned CLI ownership and instance/token identity; socket cleanup requires matching provenance/inode. Atomic JSON replacement flushes file data and the POSIX parent directory before dependent tombstone cleanup. CLI root/managed markers, runtime owners and client prefixes change together; preserving the SQLite identity does not authorize old-state adoption.
Each pairing retains its explicit API origin through retirement. Local revokedAt and original child audit deadlines are never renewed by retries. Retired-key cleanup durably removes credentials before their no-longer-needed tombstones; no old pairing is resurrected. Expired pending offers are pruned24hours after original expiry. Managed selection is separate from pairing/config JSON: `managed/update.json` records only verified exact scoped packages, retained bootstrap/previous, candidate/error/compatibility and persisted discovery deadlines. `managed/auto-disabled` is an independent marked opt-out that wins during staging. Roots and managed directories retain separate ownership markers, foreign entries block purge, and official/companion data paths must not overlap.

MOREMOTE_CLI_HOME or --data-dir overrides platform state defaults: ~/Library/Application Support/MoRemoteCLI on macOS, LOCALAPPDATA/MoRemoteCLI on Windows, XDG_STATE_HOME/moremote-cli (fallback ~/.local/state/moremote-cli) on Linux. PASEO_HOME selects the official read-only home, The default connection uses the private owner endpoint in `paseo.pid`, or a matching live `worker-owner-endpoint.json` published during a supervisor upgrade. No password or legacy credential is sent on owner IPC. Older daemons use the original listener. For an explicit target or a legacy listener, authentication uses a target password, then `PASEO_PASSWORD`, then `local-credential` only for a matching listener. Local startup eligibility also checks initialized home files as described below. No credential discovery scans or official writes. The unpublished former moremote-companion identity has no command/env aliases or automatic state adoption.

Unreleased single-pairing onboarding uses explicit `setup --yes`: stop only the
owned CLI runtime/service, reload its latest configuration, authenticate the
existing official daemon and preserve its exact identity, then enable cloud and
local enrollment before installing/starting the existing owned service.
Configured custom HTTPS origin/target, existing active/revoked phones and update
policy are preserved. An absent origin selects
`https://api.moremote.moxuli.com`. Source checkout without managed state
binds its own current frontend and stays manual-update. Installed packages and
retained managed state use capability-aware setup: if selected code predates
enrollment, explicit setup installs/verifies the exact current version before
enabling the feature, then moves active/bootstrap while retaining previous
packages, pairs/custom origin and the independent auto-update opt-out.
`SETUP_CURRENT_PACKAGE_UNAVAILABLE`/`SETUP_CAPABILITY_REQUIRED` are failures,
never enabled success or an older-package fallback. Nothing patches/upgrades/stops
official Paseo or global tools.

## One-time host code

`~/.moremote/host-code-routes.json` is a private, atomic list of addresses
issued for direct access (version, server ID, timestamp, direct endpoints).
It has a 15-minute verification window. No password or pairing credential is stored.

`host-code [--lan] [--tailscale]` reads the running local daemon selected by
the configured Paseo home. An explicit target must match its listener.
It accepts the standard `--data-dir` location. The options affect only this
invocation and add no persistent configuration fields. An installed frontend handles this
operation itself even when the background package is older.
When available on the absolute search path, the Tailscale CLI supplies local
device and Serve state with bounded read-only JSON commands.

- `PASEO_PASSWORD_REQUIRED` requires interactive `paseo daemon set-password`.
- `UPGRADE_PASEO_FOR_PASSWORD_STATUS` means the daemon could not attest to a password.
- `ENABLE_PASEO_RELAY` requires enabling the computer's relay.
- `PRIVATE_LAN_LISTENER_REQUIRED` requires an active RFC 1918 listener.
- `PRIVATE_LAN_NAME_REQUIRED` requires a single-label Bonjour hostname that
  resolves locally. Check Bonjour or mDNS on the computer.
- `PRIVATE_LAN_NAME_MISMATCH` means the name does not match this computer's
  active private listener. Check the advertised name, IP and port.
- `PRIVATE_LAN_HOSTNAME_DENIED` means the WebSocket upgrade returned 403.
  Add the exact Bonjour name as shown below.
- `PRIVATE_LAN_PROBE_FAILED` means the listener did not complete the
  password challenge. Check the connection, daemon version and password.
- `TAILSCALE_LISTENER_OR_SERVE_REQUIRED` requires an active Tailscale listener
  or a private Tailscale Serve HTTPS proxy for the same daemon.
- `PRIVATE_TERMINAL_REQUIRED` means stdout is redirected.

### Bonjour for LAN codes

On macOS, use `scutil --get LocalHostName` and append `.local`. On other
platforms, check that the computer's local hostname is advertised through
mDNS. Use the same Paseo home as the running daemon. A synthetic example
below preserves an existing entry and adds one exact name.

```sh
paseo daemon config get daemon.hostnames --home ~/.paseo
paseo daemon config set daemon.hostnames '["existing.example","desk.local"]' --home ~/.paseo
```

Merge the returned entries before setting the JSON array. Do not enable
wildcards. Follow any reload or restart instructions from Paseo and rerun
`moremote-cli host-code --lan` in a private terminal.

## Selecting the Paseo startup owner

`configure --paseo-startup companion|external` sets the optional schema-1
`paseoStartup` field while the companion is stopped. It is independent of
pairing and automatic updates. A missing field selects `companion`. Invalid
values fail validation. An explicit target always implies `external`.
`status` reports the effective mode and `runtime.paseoStartup` reports
the current startup stage and last error code when a runtime is present.

Choose `external` when another service controls Paseo. The companion never
attempts a launch, including after login with an empty or stale process record.
Older runtimes predating 0.1.16 ignore this preference.

In `companion` mode the startup check verifies local ownership and initialization
using config, keypair, server identity and process files. A pinned identity
must match. An absent supervisor can be started using `paseo daemon start`
and the saved local configuration. Failures retry with bounded backoff
independent of cloud work. A live supervisor, successful start or authenticated
connection ends that phase for the lifetime of this runtime. There is no
ongoing PID poll or restart on a disconnect. The host service owns subsequent
supervisor replacement. Worker and relay recovery remain inside Paseo.

Local launches under systemd use an isolated user scope. The companion installer
attempts to enable user lingering on Linux. macOS and Windows start the
installed companion after user login.

On Windows, the owned background task uses a windowless launcher after the
current user signs in. The CLI builds the bundled launcher using the system
.NET Framework compiler and stores it in private managed state. It can start on
battery and restart after abnormal exit. When the updated runtime next runs, it
upgrades existing enabled owned tasks with stock settings in place. Disabled, missing and customized tasks are
left alone. Installing the npm package or saving a host in the App does not
register a background task. Existing CLI users without a task can run
`moremote-cli service-install --yes` once to enable sign-in startup without
re-pairing. An installation that is not running cannot update itself.

The custom-domain default applies only when `apiOrigin` is absent. Every saved
origin remains authoritative, including the former default
`https://moremote-cloud-ingress.pages.dev`; setup, expert pairing and runtime do
not migrate it. Existing per-phone origins, original pending offers and exact
cloud-create bytes retain their original authority. Both domains must directly
serve the same notification service; redirects are not a migration mechanism.
Release the new default only after custom-domain DNS and TLS are verified.

Optional schema-1 fields are `localEnrollment:{home:<absolute user home>}` and
at most16 `enrollmentRequests`. Only explicit setup supplies that home; ordinary
`run`/tests with legacy configuration never create discovery in the real HOME.
Each durable record stores the exact request bytes, SHA256 fingerprint, parsed
request, original pair/offer, exact cloud-create JSON bytes and confirmed-create
flag. Per-pair `automaticClientId` and `automaticRequestId` retain app/request
identity without replacing an old pair. Runtime-cycle ownership serializes all enrollment/config changes;
there is no second config writer or background watcher.

Config reads, owned-resource validation and atomic writes share a524288-byte
bound, including the serialized trailing newline. This accommodates16 maximum
4096-byte requests even when literal tab/newline bytes expand during JSON
serialization. Oversize writes fail before replacing any config. Fresh `run`
initializes config only after acquiring runtime ownership; duplicate `run`
refuses without rewriting a live enrollment snapshot.
Private text reads allow at most3attempts across atomic replacements. A POSIX
pathname lookup returning a retired inode with link count0 permits reopening
only after a different ordinary owned replacement passes strict validation.
No retired handle bytes are returned; linked/foreign/insecure resources and
observed in-place mutation remain failures. Mutation-path ownership is unchanged.

The private tree is `<home>/.moremote-cli-connect/<sha256(UTF8 daemonServerId)>/`;
its parent/host/request/response directories have owned markers and POSIX0700.
Descriptor and secret responses are0600; official-created requests may be0644
inside the private request directory. Reject links, foreign markers/owners,
collisions and competing runtime locks before cloud creation. Windows relies on
the user-profile ACL. Only this owned local tree is written, not official files.
The app gets the real home via official directory suggestions, never a guessed
path. Descriptor includes the configured/default validated HTTPS `apiOrigin`,
which pins the original canonical offer's origin.

Unchanged request bytes resume the same endpoint and idempotent create bytes
through lost acknowledgements/restarts; changed bytes/client/daemon/expiry fail
closed. No more than16 request files are consumed per cycle and no more than16
pairs exist. At most one optional cloud-create attempt runs per cycle with its
own3s abort deadline; existing phones retain ordinary controls/command handling.
Descriptor lifetime90s/renewal30s; request/offer lifetime at most600s.
Activation/expiry removes private responses, expiry removes durable request
records. An old exact request remains disabled after revocation; only the app's
explicit fresh Enable request may create a new endpoint after prior retirement.
Full schemas and ownership behavior:
[single-pairing contract](specs/05-endpoint-and-lifecycle.md#single-pairing-local-enrollment-v1-unreleased).

Loading config, `check` and `status` do not create discovery, enable cloud,
select an origin, enroll or install a service; `check --connect` is read-only.
Manual `pair` remains expert-only and installs no service. Published0.1.2 lacks
`setup` and still requires explicit origin/cloud configuration before manual
pairing; this source delta is not published.

## Central limits (src/limits.ts)

Envelope request128KiB; decrypted content64KiB; send text60000 UTF-8 bytes; command/control TTL300s; enrollment/state/attention maximum600s; receipt/controlReceipt maximum8KiB serialized envelope with600s attestation interval; future clock tolerance120s (never expiry grace). User payloads expire at original TTL, minimal encrypted receipts/evidence remain24h after original operation/control expiry. Receipt revision is persisted before I/O; control ack revision1 is immutable. At most1000 operations,1000 controls and1000 attention records per pairing,100 tasks/snapshot,10 pending requests/task,16 providers,8 windows/balances/provider. Raw enhanced request limit8KiB; whole state limit60000bytes. State refresh30s, polling3s backing off to30s, HTTP timeout20s, official connection/read15s, SDK mutation timeout per pinned upstream. Capacity errors never silently evict live authority.
HTTP response limit is5MiB, separately from the128KiB request limit; the relay count-bounds command/control pages to32. This permits real bounded acquisition pages without silently truncating valid large commands.
Local pair revocation tombstones are capped at4096, never evicting live protection. Exhaustion is an explicit failure. Running cleanup removes a tombstone only after its pairing credentials have been durably removed and all immutable child audit deadlines have passed. Offline configuration-only reads cannot prune revoked keys without their journal.

HTTP429/503 may carry Retry-After as seconds or a canonical HTTP-date. Validate
it, bound 503 to one day and 429 to 32 days and retain a fixed deadline per API origin. By default,
paused origins make no repeated3second HTTP attempts; unrelated origins keep
their own cadence. Daily 429 `daily_work_limit` with `x-moremote-budget:normal`
and a future numeric `x-moremote-reset` consistent with Retry-After pauses normal
requests alone. Recovery routes still require server admission; hints grant no
authority. Missing/malformed hints, outages, disable and recovery exhaustion
retain origin-wide fences. Once observed, a pause fences its scope for the
remainder of the cycle even if slow SDK work outlasts the deadline. The next
cycle first reacquires controls before publication, receipt recovery or command acquisition.
Never reseal/renew an action or automatically repeat an uncertain mutation.

Use the later of Retry-After and a valid monthly reset. A headerless 429
backs off from 5 seconds to 5 minutes. A rolling ordinary pause permits
delivery. Host responses carry registration hints. Refresh a negative on changed active work after five minutes. A newly
finished turn can also request one check on the next local cycle after
750 ms. A hint on an intervening notification, receipt or state write
satisfies it. Reopening a conversation, shrinking the finished set or
changing only an attention timestamp does not qualify as a new finish. A sleeping pair pauses fanout separately for five minutes.

A successful upload acknowledges only those exact state/receipt bytes and
revision. Lost acknowledgements retain immutable retry bytes; acknowledged
snapshots/receipt revisions are not retransmitted each poll. Relay disappearance
or retirement fences execution but is not authenticated endpoint revocation.
Retired recovery ends at original child audit deadlines without extending them.

## Notification-only cloud use

Cloud opt-in owns native notifications, replies and approvals only. Pending forms
are encrypted with exact request-instance bindings; no titles, usage or general
task directory leave through `/state`. Current empty state is cleared once and
is not renewed. Nonempty hydration renews with120seconds remaining of600seconds.
Unknown publication retries retain their original envelope until expiry; this
never grants authority to replay an uncertain user action. WidgetKit, ActivityKit
and ordinary app/extension sends are independent official Paseo clients. No
activity/widget provider registration or discovery command remains.

## Service resources

On macOS and Linux, explicit installation stores absolute installer PATH
entries in the private job variable `MOREMOTE_INSTALL_PATH`. It skips npm
project bin directories, empty and relative entries and control characters.
A snapshot over 32 KiB is omitted. The variable does not replace the service
manager's PATH. Managed updates do not need to rewrite an existing job.

Only a local launch attempt reads the login PATH. A noninteractive login
shell runs a fixed command with a 2.5-second deadline and a 32 KiB result
limit. Startup files can run their normal login commands. Use a login file
for custom version managers. Interactive-only settings may be absent.
The companion ignores banners and other exports. It keeps successful
results for up to two minutes and failures for 30 seconds in that startup
phase. If the probe fails it still uses the inherited PATH, Node, npm
prefixes, the snapshot and common user and system bins. Existing launcher
choices in PATH, beside Node and in configured npm prefixes take precedence.

Windows retains the interactive user's inherited PATH. Search handles
`Path` and `PATH` as one variable and includes per-user npm, local and Cargo
directories. Sign-in tasks can inherit an older environment until a new
sign-in. No login shell or arbitrary command script runs on Windows.

Explicit reinstallation accepts recognized stock definitions. Extra keys,
unrecognized templates and changed snapshots cause
`SERVICE_DEFINITION_MODIFIED`. Keep a backup of the edited file or task
and restore its generated form before retrying. An edited registration can
still be stopped using the normal ownership checks.


Activity title support has no new config toggle. While existing local enrollment
owns its daemon lock, it publishes a nonsecret private file at
`<home>/.moremote-cli-activity/<sha256(UTF8 daemonServerId)>/capabilities.json`.
The exact version1 capability contains daemon/instance identity, the current
descriptor's measuredAt/expiresAt and `titleHints:1`; it renews with that90s/30s
descriptor lease and is removed only by the matching instance. This independent
marked0700/0600 tree leaves legacy discovery and rollback layouts unchanged.
Only an active activity acquires the additional bounded100-workspace official
read subscription. Targets omitted from that page acquire at most32 exact owned
reads, with exact-ID checks on prefix-query responses. Legacy hosts use one-time
non-subscribing seeds and retain the broad stream, preserving their connection-wide
subscription slot. Recovery metadata shares a132-row cap; every stop releases
owners and fences late responses. Phone source hints are at most32 entries and
4000 UTF-8 JSON bytes, contain IDs/source only, and do not change config, authority
or cloud cadence. When a workspace title is unavailable, its activity uses a
generic name until verified metadata arrives.

macOS: user Library/LaunchAgents/com.moremote.cli.plist. Linux: XDG_CONFIG_HOME/systemd/user/moremote-cli.service (fallback user .config). Windows: current-user task MoRemoteCLI and UTF-16 XML in CLI state, InteractiveToken/LeastPrivilege; built-in PowerShell checks exact existing task ownership before schtasks mutation. Marker binds the data-directory hash; manager registration/file ownership mismatch fails closed. A private CLI root marker refuses nonempty foreign directories and gates purge. No official Paseo service/resource is altered. Missing managers fail honestly.

## Update source

Only exact `@moxuli/moremote` versions from https://registry.npmjs.org are installed with lifecycle scripts disabled. Immutable private prefixes retain the bootstrap and last-known-good packages. Managed installed-package run and explicit per-user service installation use a retained supervisor, six-hour persisted checks, independent opt-out and whole-cycle IPC drain before candidate activation. Source checkout run stays manual; foreign/read-only resources fail honestly. `status` reports actual runtime version plus active/pending/previous/error/deadline facts. `auto-update --disable` prevents all queued activation until re-enabled. Compatible storage/wire protocol is checked before any drain; incompatible candidates remain manual. No official daemon/global package/Node upgrade. See [full lifecycle](specs/06-managed-updates.md) and [release prerequisites](releasing.md).


## Notification presentation bounds — unreleased

`src/notification-preview.ts` bounds UTF-8 title/host/body to256/128/960 bytes,
removes invisible controls and generated UI source, and preserves whole graphemes.
The full APNs payload remains at most4,096 bytes, including both envelopes and
localized fallback. There is no new user setting, origin rewrite, dependency or
cloud call. Current-turn canonical history reads are optional, at most30 entries,
five seconds each and two concurrent tails; expired/stale completion cannot gain
new authority. Feature support is observed on existing authenticated responses,
never by changing a failed immutable publication.

## Local diagnostics

The read-only doctor --json command uses the same local target and identity checks as host-code. The optional --lan flag requests a non-persistent Bonjour probe.
