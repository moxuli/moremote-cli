# Paseo startup ownership

**Goal** Keep automatic startup for a local installation and let a service manager replace its own daemon without competition.

**Architecture** Each Node 24 companion runtime gets one startup phase.
Configuration selects its owner. A separate client loop retains its reconnect
and delivery responsibilities. No new service, credentials, provider calls,
protocol changes or supervisor signals.

## Startup and reconnection

- [x] In `tests/paseo-reconnect.test.ts` and `tests/paseo-startup.test.ts`, use a synthetic home and a recording
  launcher. Exercise the first launch during a stalled receipt, then remove
  the process record, close the connection and wait past the previous grace.
  Restore the same identity and verify subscriptions resume with one launch.
  Run `node --import tsx --test tests/paseo-reconnect.test.ts` before and after.
- [x] In `src/paseo-startup.ts`, consume `readConfig: () => Promise<Config>`
  and `AbortSignal` in the startup task. Exit on an existing supervisor,
  authenticated connection, cancellation, external ownership or successful
  launch. Retain bounded retry on startup errors. Preserve the successful
  launch callback used to interrupt the connection wait in `src/runtime.ts`.
- [x] In `src/config.ts` validate `paseoStartup?: 'companion' | 'external'`.
  Export `paseoStartup(config: Config): 'companion' | 'external'` for both
  launch admission and diagnostics. In `src/cli.ts` support the stopped
  companion's configure command and status. Verify reject, persistence,
  effective target precedence and no retargeting through `tests/cli.test.ts`.
- [x] Commit the tested change as `Respect host-managed Paseo startup and reconnect without taking over`.

## Publication

- [x] Update `README.md`, `docs/configuration.md`, both lifecycle specs,
  `CHANGELOG.md`, `package.json` and the two root version entries in
  `package-lock.json`. Include the pending Windows windowless login change.
- [x] Run `npm run check`, `node scripts/release.mjs validate`, and
  `npm run smoke:upgrade`. Review the full candidate and follow the
  [release procedure](../releasing.md) for v0.1.16.

See [release evidence](../releases/v0.1.16.md) for the verified source and archive.
