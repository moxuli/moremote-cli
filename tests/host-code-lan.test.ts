import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { wrapSessionMessage } from '@getpaseo/protocol/messages';

// The child sees a synthetic network interface. All sockets stay on loopback,
// including the numeric-IP probe made with the Bonjour Host header.
const terminal = `
  import os from 'node:os';
  import dns from 'node:dns/promises';
  import http from 'node:http';
  import cp from 'node:child_process';
  import { promisify } from 'node:util';
  import { syncBuiltinESMExports } from 'node:module';
  const ip = '192.168.3.20';
  os.networkInterfaces = () => ({ demo: [{ internal: false, family: 'IPv4', address: ip }] });
  os.hostname = () => 'desk';
  const exec = cp.execFile;
  cp.execFile = (...args) => exec(...args);
  cp.execFile[promisify.custom] = async (path, ...args) => {
    if (path === '/usr/sbin/scutil') return {stdout: 'desk'};
    return promisify(exec)(path, ...args);
  };
  dns.lookup = async name => {
    if (name !== 'desk.local' || !process.env.DEMO_NAME_IP) throw Error('NO_NAME');
    return [{ address: process.env.DEMO_NAME_IP, family: 4 }];
  };
  const request = http.request;
  http.request = (options, ...args) => {
    if (options.host === ip && options.localAddress === ip) {
      return request({ ...options, host: '127.0.0.1', localAddress: '127.0.0.1' }, ...args);
    }
    if (options.host !== '127.0.0.1' && options.host !== 'localhost') throw Error('NOT_LOCAL');
    return request(options, ...args);
  };
  syncBuiltinESMExports();
  Object.defineProperty(process.stdout, 'isTTY', { value: true });
`;

test('host-code --lan validates Bonjour, real /ws upgrade and password admission before publication', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lan-code-'));
  const serverId = 'synthetic-computer';
  let mode = 'forbidden';
  let probes = 0, offers = 0;
  const hellos: any[] = [];
  const daemon = new WebSocketServer({
    host: '127.0.0.1', port: 0,
    verifyClient({ req }, done) {
      if (!req.headers.host?.startsWith('desk.local:')) return done(true);
      probes++;
      assert.equal(req.url, '/ws');
      assert.ok(!req.headers.authorization && !req.headers.cookie && !req.headers['sec-websocket-protocol']);
      done(mode !== 'forbidden', 403, 'Host not allowed');
    },
  });
  t.after(async () => {
    for (const client of daemon.clients) client.terminate();
    daemon.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(daemon, 'listening');
  const address = daemon.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const listen = '127.0.0.1:' + port;
  await writeFile(join(home, 'paseo.pid'), JSON.stringify({ listen }));
  daemon.on('connection', (socket, request) => {
    const reply = (m: any) => socket.send(JSON.stringify(wrapSessionMessage(m)));
    socket.on('message', data => {
      const frame = JSON.parse(data.toString());
      if (request.headers.host === 'desk.local:' + port) {
        hellos.push(frame);
        if (mode === 'unprotected') {
          reply({ type: 'status', payload: { status: 'server_info', serverId } });
        } else {
          socket.send(JSON.stringify({ type: 'hello.rejected', reason: 'password_required', accepts: ['password'] }));
        }
        return;
      }
      if (frame.type === 'hello') {
        reply({ type: 'status', payload: { status: 'server_info', serverId, features: { daemonStatusRpc: true } } });
      } else if (frame.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong' }));
      } else if (frame.type === 'session') {
        const { type, requestId } = frame.message;
        if (type === 'daemon.get_status.request') {
          reply({ type: 'daemon.get_status.response', payload: {
            requestId, serverId: mode === 'wrong-daemon' ? 'other' : serverId,
            pid: 1, nodePath: 'node', listen, providers: [], passwordConfigured: true,
            extraListeners: [{ address: '192.168.3.20:' + port, state: 'listening' }],
          } });
        } else if (type === 'daemon.get_pairing_offer.request') {
          offers++;
          const identity = {
            v: 2, serverId, daemonPublicKeyB64: Buffer.alloc(32, 12).toString('base64'),
            relay: { endpoint: 'relay.example.test:443', useTls: true }, minimumSecurityMode: 'protected',
          };
          const url = 'https://example.test/#offer=' + Buffer.from(JSON.stringify(identity)).toString('base64url');
          reply({ type: 'daemon.get_pairing_offer.response', payload: { requestId, url, relayEnabled: true } });
        }
      }
    });
  });
  async function command(ip = '192.168.3.20') {
    const child = spawn(process.execPath, [
      '--import', 'tsx', '--import', 'data:text/javascript,' + encodeURIComponent(terminal), 'src/cli.ts', 'host-code', '--lan',
    ], {
      timeout: 60000,
      env: {
        ...process.env, PATH: '', HOME: home, USERPROFILE: home, PASEO_HOME: home,
        PASEO_PASSWORD: 'synthetic-password', MOREMOTE_CLI_HOME: join(home, 'missing'), DEMO_NAME_IP: ip,
      },
    });
    let output = '', errors = '';
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => errors += chunk);
    const [code] = await once(child, 'close');
    assert.ok(!errors.includes('#offer=') && !errors.includes('synthetic-password'));
    return { code, output, errors };
  }
  const proof = join(home, '.moremote', 'host-code-routes.json');
  const denied = await command();
  assert.ok(denied.code === 1 && !denied.output && denied.errors.includes('PRIVATE_LAN_HOSTNAME_DENIED'));
  assert.ok(denied.errors.includes('daemon.hostnames'));
  assert.equal(probes, 1);
  for (const ip of ['', '192.168.3.21']) {
    const missing = await command(ip);
    assert.ok(missing.code === 1 && !missing.output && missing.errors.includes('PRIVATE_LAN_NAME'));
  }
  mode = 'wrong-daemon';
  const mismatch = await command();
  assert.ok(mismatch.code === 1 && !mismatch.output && mismatch.errors.includes('IDENTITY'));
  assert.equal(probes, 1);
  mode = 'unprotected';
  const unsafe = await command();
  assert.ok(unsafe.code === 1 && !unsafe.output && unsafe.errors.includes('PRIVATE_LAN_PROBE_FAILED'));
  assert.equal(offers, 0);
  await assert.rejects(readFile(proof), { code: 'ENOENT' });
  mode = 'allowed';
  const allowed = await command();
  assert.ok(allowed.code === 0 && allowed.output.includes('#offer='));
  assert.equal(probes, 3);
  assert.equal(offers, 1);
  assert.equal(hellos.length, 2);
  assert.ok(hellos.every(hello => hello.type === 'hello' && !hello.auth && hello.capabilities?.hello_rejection));
  assert.deepEqual(JSON.parse(await readFile(proof, 'utf8')).direct, [{ host: 'desk.local', port, useTLS: false }]);
});
