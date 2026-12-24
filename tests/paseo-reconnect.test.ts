import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { wrapSessionMessage } from '@getpaseo/protocol/messages';
import { saveConfig, type Config } from '../src/config.ts';
import { makeOffer } from '../src/pairing.ts';
import { OperationJournal } from '../src/journal.ts';
import { sealEnvelope, decode } from '../src/crypto.ts';
import { requestControl, controlEndpoint } from '../src/control.ts';
import { allowPaseoStartup } from '../src/windows-notifications.ts';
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

test('one local start during cloud delay, then reconnect across supervisor replacement without taking over', { timeout: 170000 }, async () => {
  const root = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'mrw-e2e-'));
  const dir = join(root, 'cli');
  const paseoHome = join(root, 'paseo');
  const binDir = join(root, 'bin');
  const startLog = join(root, 'paseo-starts.jsonl');
  const credToken = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE';

  let unblockCloud!: () => void;
  const cloudGate = new Promise<void>(resolve => { unblockCloud = resolve; });
  let waitingForCloud = false;
  const cloud = createServer(async (_request, response) => {
    waitingForCloud = true;
    await cloudGate;
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ ok: true }));
  });
  cloud.listen(0, '127.0.0.1');
  await once(cloud, 'listening');
  const cloudAddress = cloud.address();
  assert.ok(cloudAddress && typeof cloudAddress !== 'string');
  const apiOrigin = `http://127.0.0.1:${cloudAddress.port}`;
  const { pair } = makeOffer(apiOrigin);
  pair.active = true;

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const addr = wss.address();
  assert.ok(addr && typeof addr !== 'string');
  let subscriptions = 0;

  wss.on('connection', socket => {
    const reply = (message: unknown) => socket.send(JSON.stringify(wrapSessionMessage(message)));
    socket.on('message', data => {
      const f = JSON.parse(data.toString());
      if (f.type === 'hello') {
        reply({ type: 'status', payload: { status: 'server_info', serverId: 'srv_watchdog_e2e', hostname: 'SyntheticWatchdog', features: { explicitEventSubscriptions: true, ownedSubscriptions: true } } });
      } else if (f.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong' }));
      } else if (f.type === 'session') {
        const m = f.message;
        if (m.type === 'session.events.set_subscription.request') {
          subscriptions++;
          reply({ type: 'session.events.set_subscription.response', payload: { requestId: m.requestId, subscriptionId: 's1' } });
        }
        else if (m.type === 'fetch_agents_request') reply({ type: 'fetch_agents_response', payload: { requestId: m.requestId, ...(m.subscribe ? { subscriptionId: 'agents' } : {}), entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } } });
        else if (m.type === 'subscription.release.request') reply({ type: 'subscription.release.response', payload: { requestId: m.requestId } });
      }
    });
  });

  const pidPath = join(paseoHome, 'paseo.pid');
  const published = JSON.stringify({ pid: process.pid, listen: '127.0.0.1:' + addr.port });
  let child: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown> | undefined;

  try {
    await Promise.all([mkdir(paseoHome, { mode: 0o700 }), mkdir(binDir, { mode: 0o700 })]);
    await writeFile(join(paseoHome, 'daemon-keypair.json'), '{}', { mode: 0o600 });
    await writeFile(join(paseoHome, 'server-id'), 'srv_watchdog_e2e\n', { mode: 0o600 });
    await writeFile(join(paseoHome, 'local-credential'), credToken + '\n', { mode: 0o600 });

    const fakeScript = join(root, 'fake-paseo.mjs');
    await writeFile(
      fakeScript,
      `import { appendFileSync, writeFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(startLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
writeFileSync(${JSON.stringify(pidPath)}, ${JSON.stringify(published)});
`,
      { mode: 0o600 },
    );

    if (process.platform === 'win32') {
      const pkgDir = join(binDir, 'node_modules', '@getpaseo', 'cli'), pkgBin = join(pkgDir, 'bin');
      await mkdir(pkgBin, { recursive: true });
      await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: '@getpaseo/cli', type: 'module' }));
      await writeFile(join(pkgBin, 'paseo'), `import ${JSON.stringify(pathToFileURL(fakeScript).href)};\n`);
    } else {
      await writeFile(join(binDir, 'paseo'), `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
    }

    await saveConfig(dir, baseConfig(paseoHome, {
      daemonServerId: 'srv_watchdog_e2e', cloudEnabled: true, allowLoopbackHttp: true, apiOrigin, pairs: [pair],
    }));
    // Previously executed durable work can require HTTP before the daemon is available.
    const journal = new OperationJournal(join(dir, 'journal.sqlite'));
    try {
      const id = '11111111-1111-4111-8111-111111111111', issuedAt = Date.now();
      const key = decode(pair.rootKey, 32);
      journal.prepare(await sealEnvelope(key, { version: 1, pairId: pair.pairId, id,
        channel: 'command', issuedAt, expiresAt: issuedAt + 300000 },
        { type: 'send', agentId: 'synthetic', messageId: id, text: 'already executed' }));
      journal.dispatched(pair.pairId, id);
      journal.outcome(pair.pairId, id, 'accepted', await sealEnvelope(key, {
        version: 1, pairId: pair.pairId, id, channel: 'receipt', issuedAt, expiresAt: issuedAt + 600000,
      }, { operationId: id, state: 'accepted', revision: 1 }));
    } finally { journal.close(); }
    assert.ok(Buffer.byteLength(controlEndpoint(dir)) < 100 || process.platform === 'win32');
    child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', "import { runRuntime } from './src/runtime.ts'; await runRuntime(process.argv[1]); process.disconnect?.();", dir], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, HOME: root, USERPROFILE: root, INVOCATION_ID: '', PASEO_PASSWORD: '', PATH: `${binDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}` },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    exited = once(child, 'exit');

    const waitUntil = async (fn: () => Promise<boolean>, label: string, ms = 60000) => {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        try { if (await fn()) return; } catch {}
        await sleep(50);
      }
      throw Error(label);
    };

    // An elevated or unverified Windows runtime never starts Paseo itself (hosted
    // Windows runners are elevated). There the user's own Paseo appears instead.
    const autostarts = await allowPaseoStartup();
    if (!autostarts) await writeFile(pidPath, published);
    await waitUntil(async () => waitingForCloud, 'CLOUD_REQUEST_MISSING');
    // The held request itself gives up after 20 s, so a start that waited for it comes later than this.
    await waitUntil(async () => !autostarts || (await readFile(startLog, 'utf8')).length > 0,
      'CLOUD_REQUEST_BLOCKED_LOCAL_AUTOSTART', 15000);
    unblockCloud();
    await waitUntil(async () => {
      const st = await requestControl(dir, 'status');
      return st?.stage === 'cloud-enabled' && subscriptions > 0;
    }, 'BOOT_AUTOSTART_FAILED');

    const previous = subscriptions;
    await rm(pidPath);
    for (const sock of wss.clients) sock.terminate();
    await waitUntil(async () => (await requestControl(dir, 'status'))?.stage === 'degraded',
      'DISCONNECT_NOT_OBSERVED');
    // Cover the former 4s grace and 2s poll while the deployment is stopped.
    await sleep(6500);
    await writeFile(pidPath, published);
    await waitUntil(async () => subscriptions > previous &&
      (await requestControl(dir, 'status'))?.stage === 'cloud-enabled', 'RECONNECT_FAILED', 22000);

    const starts = (await readFile(startLog, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line));
    assert.deepEqual(starts, autostarts ? [['daemon', 'start', '--home', paseoHome, '--timeout', '15']] : []);
    assert.equal((await requestControl(dir, 'stop'))?.ok, true);
    assert.equal((await exited)[0], 0);
    assert.equal(await readFile(pidPath, 'utf8'), published);
  } finally {
    unblockCloud();
    cloud.closeAllConnections();
    await new Promise<void>(resolveClose => cloud.close(() => resolveClose()));
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited?.catch(() => {});
    }
    for (const sock of wss.clients) sock.terminate();
    await new Promise<void>(resolveClose => wss.close(() => resolveClose()));
    await rm(root, { recursive: true, force: true });
  }
});
