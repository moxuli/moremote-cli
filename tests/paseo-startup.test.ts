import type { Config } from '../src/config.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PaseoStartup,
  canManageLocalPaseo,
  isPaseoPidAlive,
  resolvePaseoLauncher,
  spawnPaseoStart,
} from '../src/paseo-startup.ts';

function baseConfig(paseoHome: string, overrides: Partial<Config> = {}): Config {
  return {
    version: 1,
    clientId: 'moremote-cli-watchdog-test',
    paseoHome,
    allowLoopbackHttp: false,
    cloudEnabled: false,
    pairs: [],
    ...overrides,
  };
}

test('canManageLocalPaseo fails closed on missing identity, symlinks, directories, or mismatched server-id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mrw-elig-'));
  try {
    const home = join(root, 'paseo');
    assert.equal(canManageLocalPaseo(baseConfig(home)), false, 'missing paseoHome must not be managed');

    await mkdir(home, { mode: 0o700 });
    assert.equal(canManageLocalPaseo(baseConfig(home)), false, 'empty paseoHome must not be managed');

    // config.json alone is not sufficient initialization proof
    await writeFile(join(home, 'config.json'), '{}');
    assert.equal(canManageLocalPaseo(baseConfig(home)), false, 'config.json alone must not suffice');

    await writeFile(join(home, 'daemon-keypair.json'), '{}');
    assert.equal(canManageLocalPaseo(baseConfig(home)), true);

    assert.equal(canManageLocalPaseo(baseConfig(home, { target: 'tcp://127.0.0.1:6767' })), false);
    assert.equal(canManageLocalPaseo(baseConfig(home, { target: 'https://remote.example:6767' })), false);

    // Pinned daemonServerId must fail closed if server-id is missing, symlinked, or a directory
    assert.equal(canManageLocalPaseo(baseConfig(home, { daemonServerId: 'srv_actual' })), false, 'missing server-id must fail closed when pinned');

    await writeFile(join(home, 'server-id'), 'srv_actual\n');
    assert.equal(canManageLocalPaseo(baseConfig(home, { daemonServerId: 'srv_other' })), false);
    assert.equal(canManageLocalPaseo(baseConfig(home, { daemonServerId: 'srv_actual' })), true);

    if (process.platform !== 'win32') {
      const linkHome = join(root, 'paseo-link');
      await symlink(home, linkHome);
      assert.equal(canManageLocalPaseo(baseConfig(linkHome)), false, 'symlinked paseoHome must be rejected');

      // Symlinked server-id pointing elsewhere must fail closed even when pinned
      const otherServerId = join(root, 'other-server-id');
      await writeFile(otherServerId, 'srv_other\n');
      await rm(join(home, 'server-id'));
      await symlink(otherServerId, join(home, 'server-id'));
      assert.equal(canManageLocalPaseo(baseConfig(home, { daemonServerId: 'srv_actual' })), false, 'symlinked server-id must be rejected');
      await rm(join(home, 'server-id'));

      // Directory at server-id must fail closed
      await mkdir(join(home, 'server-id'));
      assert.equal(canManageLocalPaseo(baseConfig(home, { daemonServerId: 'srv_actual' })), false, 'directory server-id must be rejected');
      await rm(join(home, 'server-id'), { recursive: true });
      await writeFile(join(home, 'server-id'), 'srv_actual\n');

      // Symlinked config.json must fail closed even when daemon-keypair.json is valid
      await rm(join(home, 'config.json'));
      await symlink(otherServerId, join(home, 'config.json'));
      assert.equal(canManageLocalPaseo(baseConfig(home, { daemonServerId: 'srv_actual' })), false, 'symlinked config.json must fail closed');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('isPaseoPidAlive rejects dead, malformed, and pre-boot PIDs while accepting current-boot live PIDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mrw-pid-'));
  try {
    assert.equal(isPaseoPidAlive(root), false);

    await writeFile(join(root, 'paseo.pid'), JSON.stringify({ pid: 999999, startedAt: new Date().toISOString() }));
    assert.equal(isPaseoPidAlive(root), false);

    const livePid = process.ppid > 1 ? process.ppid : 1;
    if (livePid > 1) {
      const veryOld = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
      await writeFile(join(root, 'paseo.pid'), JSON.stringify({ pid: livePid, startedAt: veryOld }));
      assert.equal(isPaseoPidAlive(root), false, 'pre-boot PID reuse must be classified dead');

      if (process.platform === 'linux') {
        await writeFile(
          join(root, 'paseo.pid'),
          JSON.stringify({ pid: livePid, startedAt: new Date().toISOString(), bootId: '00000000-0000-0000-0000-000000000000' }),
        );
        assert.equal(isPaseoPidAlive(root), false, 'stale Linux bootId must be classified dead');
      }

      await writeFile(join(root, 'paseo.pid'), JSON.stringify({ pid: livePid, startedAt: new Date().toISOString() }));
      assert.equal(isPaseoPidAlive(root), true);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolvePaseoLauncher searches PATH, node sibling bin, .npmrc prefix, and avoids Windows cmd.exe fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mrw-resolve-'));
  try {
    const pathBin = join(root, 'path-bin');
    const nodeRoot = join(root, 'node-root');
    const nodeBin = join(nodeRoot, 'bin');
    const customPrefix = join(root, 'custom-npm');
    const customBin = join(customPrefix, 'bin');
    const fakeNode = join(nodeBin, process.platform === 'win32' ? 'node.exe' : 'node');
    const paseoPkgBin = join(nodeRoot, 'lib', 'node_modules', '@getpaseo', 'cli', 'bin');
    await Promise.all([
      mkdir(pathBin, { recursive: true }),
      mkdir(nodeBin, { recursive: true }),
      mkdir(customBin, { recursive: true }),
      mkdir(paseoPkgBin, { recursive: true }),
    ]);

    const mockBin = join(pathBin, process.platform === 'win32' ? 'paseo.exe' : 'paseo');
    await writeFile(mockBin, '#!/bin/sh\nexit 0\n');
    if (process.platform !== 'win32') await chmod(mockBin, 0o755);

    const fromPath = resolvePaseoLauncher({ PATH: pathBin }, process.platform, fakeNode, root);
    assert.deepEqual(fromPath, { command: mockBin, argsPrefix: [] });

    // Stripped PATH (LaunchAgent / systemd): resolves custom .npmrc prefix including ${HOME}
    const npmrcHome = join(root, 'npmrc-home');
    await mkdir(npmrcHome, { recursive: true });
    await writeFile(join(npmrcHome, '.npmrc'), `# comment\nprefix = "${customPrefix}"\n`);
    const customPaseo = join(customBin, 'paseo');
    await writeFile(customPaseo, '#!/bin/sh\nexit 0\n');
    if (process.platform !== 'win32') {
      await chmod(customPaseo, 0o755);
      const fromNpmrc = resolvePaseoLauncher({ PATH: '/usr/bin:/bin' }, 'linux', fakeNode, npmrcHome);
      assert.deepEqual(fromNpmrc, { command: customPaseo, argsPrefix: [] });

      const envToolBin = join(npmrcHome, 'tools', 'bin');
      await mkdir(envToolBin, { recursive: true });
      const envToolPaseo = join(envToolBin, 'paseo');
      await writeFile(envToolPaseo, '#!/bin/sh\nexit 0\n');
      await chmod(envToolPaseo, 0o755);
      await writeFile(join(npmrcHome, '.npmrc'), 'prefix=${HOME}/tools\n');
      const fromEnvNpmrc = resolvePaseoLauncher({ PATH: '/usr/bin:/bin', HOME: npmrcHome }, 'linux', fakeNode, npmrcHome);
      assert.deepEqual(fromEnvNpmrc, { command: envToolPaseo, argsPrefix: [] });
    }

    // Windows .cmd without @getpaseo/cli/bin/paseo must NOT return cmd.exe
    const winDir = join(root, 'win-cmd-only');
    await mkdir(winDir, { recursive: true });
    await writeFile(join(winDir, 'paseo.cmd'), '@echo off\r\n');
    assert.equal(resolvePaseoLauncher({ PATH: winDir }, 'win32', fakeNode, join(root, 'empty-home')), null);

    // Stripped PATH (LaunchAgent / systemd): falls back to node sibling @getpaseo/cli/bin/paseo
    const jsEntry = join(paseoPkgBin, 'paseo');
    await writeFile(jsEntry, '#!/usr/bin/env node\n');
    if (process.platform !== 'win32') {
      await symlink('../lib/node_modules/@getpaseo/cli/bin/paseo', join(nodeBin, 'paseo'));
      const fromSibling = resolvePaseoLauncher({ PATH: '/usr/bin:/bin' }, 'linux', fakeNode, root);
      assert.ok(fromSibling);
      assert.equal(fromSibling.command, fakeNode);
      assert.equal(fromSibling.argsPrefix[0], '--disable-warning=DEP0040');
      assert.ok(fromSibling.argsPrefix[1].endsWith('/@getpaseo/cli/bin/paseo'));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Paseo Desktop on Windows: the ~/.local/bin trampoline and the bundled shim start the app runner directly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mrw-desktop-'));
  try {
    const app = join(root, 'Programs', 'Paseo');
    const resources = join(app, 'resources');
    const shimDir = join(resources, 'bin');
    const runner = join(resources, 'app.asar.unpacked', 'dist', 'daemon', 'node-entrypoint-runner.js');
    await mkdir(shimDir, { recursive: true });
    await mkdir(join(runner, '..'), { recursive: true });
    await writeFile(join(app, 'Paseo.exe'), '');
    if (process.platform !== 'win32') await chmod(join(app, 'Paseo.exe'), 0o755);
    await writeFile(runner, '');
    const shim = join(shimDir, 'paseo.cmd');
    await writeFile(shim, '@echo off\r\nsetlocal\r\n');
    const home = join(root, 'home');
    const localBin = join(home, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    await writeFile(join(localBin, 'paseo.cmd'), ['@echo off', `set "BUNDLED_CLI=${shim}"`, 'if not exist "%BUNDLED_CLI%" (', '  exit /b 1', ')',
      'call "%BUNDLED_CLI%" %*', 'exit /b %errorlevel%'].join('\r\n'));
    const expected = {
      command: join(app, 'Paseo.exe'),
      argsPrefix: ['--disable-warning=DEP0040', runner, 'node-script', join(resources, 'app.asar', 'node_modules', '@getpaseo', 'cli', 'dist', 'index.js')],
      env: { ELECTRON_RUN_AS_NODE: '1', PASEO_NODE_ENV: 'production', PASEO_CLI: shim },
    };
    // Found with an empty PATH: the desktop app's own trampoline directory is always searched.
    assert.deepEqual(resolvePaseoLauncher({ PATH: '' }, 'win32', join(root, 'node.exe'), home), expected);
    assert.deepEqual(resolvePaseoLauncher({ PATH: shimDir }, 'win32', join(root, 'node.exe'), join(root, 'empty-home')), expected);
    // A trampoline pointing anywhere but an app's resources\bin is never run.
    await writeFile(join(localBin, 'paseo.cmd'), `@echo off\r\nset "BUNDLED_CLI=${join(root, 'evil.cmd')}"\r\n`);
    assert.equal(resolvePaseoLauncher({ PATH: '' }, 'win32', join(root, 'node.exe'), home), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('spawnPaseoStart passes special characters safely without shell parsing and isolates systemd scope when INVOCATION_ID is set', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mrw-spawn-'));
  try {
    const binDir = join(root, 'bin');
    const trickyHome = join(root, 'Paseo &whoami %PATH%');
    const argvLog = join(root, 'argv.json');
    const systemdLog = join(root, 'systemd.json');
    const injectedMarker = join(root, 'pwned');
    await Promise.all([mkdir(binDir), mkdir(trickyHome)]);

    const paseoBin = join(binDir, 'paseo');
    await writeFile(
      paseoBin,
      `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
`,
      { mode: 0o755 },
    );
    const systemdRunBin = join(binDir, 'systemd-run');
    await writeFile(
      systemdRunBin,
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('--expand-environment=BOOL'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(systemdLog)}, JSON.stringify(args));
`,
      { mode: 0o755 },
    );

    const res = await spawnPaseoStart(trickyHome, undefined, { env: { PATH: binDir }, platform: 'darwin' });
    assert.deepEqual(res, { ok: true, code: null });
    assert.deepEqual(JSON.parse(await readFile(argvLog, 'utf8')), ['daemon', 'start', '--home', trickyHome, '--timeout', '15']);
    await assert.rejects(readFile(injectedMarker, 'utf8'));

    const dollarHome = join(root, '${MR_SLOT}');
    await mkdir(dollarHome);
    const linuxRes = await spawnPaseoStart(dollarHome, undefined, {
      env: { PATH: binDir, SHELL: '/bin/false', INVOCATION_ID: '1234567890abcdef', MR_SLOT: 'other' },
      platform: 'linux',
    });
    assert.deepEqual(linuxRes, { ok: true, code: null });
    assert.deepEqual(JSON.parse(await readFile(systemdLog, 'utf8')), [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      '--expand-environment=no',
      '--',
      paseoBin,
      'daemon',
      'start',
      '--home',
      dollarHome,
      '--timeout',
      '15',
    ]);

    // Older systemd-run without --expand-environment must refuse literal $ paths instead of risking expansion
    await writeFile(
      systemdRunBin,
      `#!${process.execPath}
if (process.argv.includes('--help')) { console.log('--scope'); process.exit(0); }
require('node:fs').writeFileSync(${JSON.stringify(injectedMarker)}, 'ran');
`,
      { mode: 0o755 },
    );
    const unsafeDollar = await spawnPaseoStart(dollarHome, undefined, {
      env: { PATH: binDir, SHELL: '/bin/false', INVOCATION_ID: '1234567890abcdef', MR_SLOT: 'other' },
      platform: 'linux',
    });
    assert.deepEqual(unsafeDollar, { ok: false, code: 'PASEO_ISOLATION_UNAVAILABLE' });
    await assert.rejects(readFile(injectedMarker, 'utf8'));

    // Refuses to run un-isolated under Linux systemd (INVOCATION_ID) when systemd-run is absent
    const isolatedBin = join(root, 'no-systemd-run');
    await mkdir(isolatedBin);
    const plainPaseo = join(isolatedBin, 'paseo');
    const unisolatedFlag = join(root, 'unisolated-ran');
    await writeFile(
      plainPaseo,
      `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(unisolatedFlag)}, 'ran');
`,
      { mode: 0o755 },
    );
    const refused = await spawnPaseoStart(trickyHome, undefined, {
      env: { PATH: isolatedBin, SHELL: '/bin/false', INVOCATION_ID: '1234567890abcdef' },
      platform: 'linux',
      systemDirs: [],
    });
    assert.deepEqual(refused, { ok: false, code: 'PASEO_ISOLATION_UNAVAILABLE' });
    await assert.rejects(readFile(unisolatedFlag, 'utf8'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('external startup never launches even when a pinned local home has no PID', async t => {
  const home = await mkdtemp(join(tmpdir(), 'mr-external-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  await writeFile(join(home, 'server-id'), 'srv_external');
  const config = baseConfig(home, { daemonServerId: 'srv_external', paseoStartup: 'external' });
  assert.equal(canManageLocalPaseo(config), false);
});

test('startup yields to a live supervisor and never polls through its upgrade', async t => {
  const home = await mkdtemp(join(tmpdir(), 'mr-owner-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  await writeFile(join(home, 'server-id'), 'srv_existing');
  const config = baseConfig(home);
  for (const owner of ['external', 'running', 'connected', 'draining']) {
    const stop = new AbortController();
    let checks = 0, launches = 0;
    const startup = new PaseoStartup({
      isAlive: () => ++checks === 1,
      startDaemon: async () => { launches++; return { ok: true, code: null }; },
    });
    await startup.run(async () => {
      if (owner === 'connected') startup.onConnected();
      if (owner === 'draining') stop.abort();
      return owner === 'external' ? {...config, paseoStartup: 'external'} : config;
    }, stop.signal, () => { launches++; });
    assert.equal(checks, owner === 'running' ? 1 : 0);
    assert.equal(launches, 0);
  }
});

test('failed startup backs off until the first success and stops when a host takes over', async t => {
  const home = await mkdtemp(join(tmpdir(), 'mr-retry-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  await writeFile(join(home, 'server-id'), 'srv_retry');
  for (const takeover of ['none', 'host', 'connection']) {
    const delays: number[] = [];
    let attempts = 0, wakes = 0;
    const startup = new PaseoStartup({
      isAlive: () => takeover === 'host' && attempts > 0,
      startDaemon: async () => {
        attempts++;
        return attempts > 5 ? {ok: true, code: null} :
          {ok: false, code: attempts === 2 ? 'PASEO_CLI_NOT_FOUND' : 'PASEO_START_FAILED'};
      },
      wait: async ms => {
        delays.push(ms);
        if (takeover === 'connection') startup.onConnected();
      },
    });
    await startup.run(async () => baseConfig(home), new AbortController().signal, () => { wakes++; });
    assert.deepEqual(delays, takeover === 'none' ? [10000,60000,120000,240000,300000] : [10000]);
    assert.equal(attempts, takeover === 'none' ? 6 : 1);
    assert.equal(wakes, takeover === 'none' ? 1 : 0);
    assert.equal(startup.status().lastCode, null);
  }
});
