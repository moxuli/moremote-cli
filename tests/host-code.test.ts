import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { wrapSessionMessage } from '@getpaseo/protocol/messages';
import { parseConnectionOfferFromUrl } from '@getpaseo/protocol/connection-offer';
import QRCode from 'qrcode';

const serverId = 'synthetic-host';
const relay = { endpoint: 'relay.example.test:443', useTls: true };
const identity = {
  v: 2, serverId, daemonPublicKeyB64: Buffer.alloc(32, 12).toString('base64'),
  relay, minimumSecurityMode: 'protected',
};
const listen = '127.0.0.1:6767';
const tailscale = { ip: '100.64.1.7', address: '100.64.1.7:6767', state: 'on' };

test('host-code displays one interoperable QR and link only on a terminal and never enrolls a phone', async t => {
  const home = await mkdtemp(join(tmpdir(), 'host-code-'));
  const daemon = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    for (const client of daemon.clients) client.terminate();
    daemon.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(daemon, 'listening');
  const address = daemon.address();
  assert.ok(address && typeof address !== 'string');
  const local = '127.0.0.1:' + address.port;
  await writeFile(join(home, 'paseo.pid'), JSON.stringify({ listen: local }));
  let passwordConfigured: boolean | undefined = true;
  let offeredId = serverId;
  const requests: string[] = [];
  daemon.on('connection', socket => {
    const reply = (m: any) => socket.send(JSON.stringify(wrapSessionMessage(m)));
    socket.on('message', data => {
      const frame = JSON.parse(data.toString());
      if (frame.type === 'hello') {
        reply({ type: 'status', payload: { status: 'server_info', serverId, features: { daemonStatusRpc: true } } });
      } else if (frame.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong' }));
      } else if (frame.type === 'session') {
        const { type, requestId } = frame.message;
        requests.push(type);
        if (type === 'daemon.get_status.request') {
          reply({ type: 'daemon.get_status.response', payload: {
            requestId, serverId, pid: 1, nodePath: 'node', listen: local, providers: [], tailscale, passwordConfigured, version: '0.21.6',
            relay: { enabled: true, endpoint: local, publicEndpoint: local, useTls: false, publicUseTls: false },
          } });
        }
        if (type === 'daemon.get_pairing_offer.request') {
          // Unknown fields, upstream QR and query must not be forwarded.
          const extra = { ...identity, serverId: offeredId, password: 'synthetic', direct: [{ host: '203.0.113.1' }] };
          const url = 'https://example.test/?private=synthetic#offer=' + Buffer.from(JSON.stringify(extra)).toString('base64url');
          reply({ type: 'daemon.get_pairing_offer.response', payload: { requestId, url, qr: 'upstream', relayEnabled: true } });
        }
      }
    });
  });
  async function command(terminal: boolean, ...args: string[]) {
    // Simulate the terminal bit for the child only. No secret output escapes the captured pipe.
    const tty = `
      import os from 'node:os';
      import { syncBuiltinESMExports } from 'node:module';
      os.networkInterfaces = () => ({ demo: [{ internal:false, family:'IPv4', address:'100.64.1.7' }] });
      syncBuiltinESMExports();
      Object.defineProperty(process.stdout,"isTTY",{value:true});
    `;
    const child = spawn(process.execPath, [
      '--import', 'tsx', ...(terminal ? ['--import', 'data:text/javascript,' + encodeURIComponent(tty)] : []),
      'src/cli.ts', ...(args[0] === 'doctor' ? args : ['host-code', ...args]),
    ], {
      timeout: 15000,
      env: { ...process.env, PATH: '', HOME: home, USERPROFILE: home, PASEO_PASSWORD: '', PASEO_HOME: home, MOREMOTE_CLI_HOME: join(home, 'missing') },
    });
    let output = '', errors = '';
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => errors += chunk);
    const [code] = await once(child, 'close');
    return { code, output, errors };
  }
  for (passwordConfigured of [true, false, undefined]) {
    const result = await command(false, 'doctor', '--json');
    assert.equal(result.code, 0);
    const report = JSON.parse(result.output);
    assert.deepEqual(report, {
      version: report.version, daemonVersion: '0.21.6', daemonRunning: true, hostCode: true,
      relayEnabled: true, relayConnected: null, passwordConfigured: passwordConfigured ?? null,
    });
    assert.match(report.version, /^\d+\./);
    assert.deepEqual(requests.splice(0), ['daemon.get_status.request']);
  }
  passwordConfigured = true;
  const redirected = await command(false);
  assert.equal(redirected.code, 1);
  assert.ok(!redirected.output && redirected.errors.includes('PRIVATE_TERMINAL_REQUIRED'));
  assert.deepEqual(requests, []);
  const ok = await command(true, '--tailscale');
  assert.equal(ok.code, 0);
  assert.deepEqual(requests.splice(0), ['daemon.get_status.request', 'daemon.get_pairing_offer.request']);
  const links = ok.output.match(/https:\/\/app\.paseo\.sh\/#offer=[A-Za-z0-9_-]+/g);
  assert.ok(links?.length === 1);
  const link = links[0];
  assert.ok(ok.output.includes(await QRCode.toString(link, { type: 'terminal', small: true, errorCorrectionLevel: 'L' })));
  assert.deepEqual(parseConnectionOfferFromUrl(link), identity);
  const payload = JSON.parse(Buffer.from(link.split('#offer=')[1], 'base64url').toString());
  assert.deepEqual(payload, { ...identity, direct: [{ host: tailscale.ip, port: 6767, useTLS: false }] });
  const file = join(home, '.moremote', 'host-code-routes.json');
  const proof = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(proof).sort(), ['direct', 'issuedAtMs', 'serverId', 'v']);
  assert.deepEqual(proof.direct, payload.direct);
  assert.equal(proof.v, 1);
  assert.equal(proof.serverId, serverId);
  assert.ok(Math.abs(proof.issuedAtMs - Date.now()) < 15000);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(!ok.errors.includes('#offer=') && !ok.output.includes('upstream'));
  for (passwordConfigured of [false, undefined]) {
    const blocked = await command(true);
    assert.ok(blocked.code === 1 && !blocked.output && blocked.errors.includes('PASSWORD'));
    assert.deepEqual(requests.splice(0), ['daemon.get_status.request']);
  }
  passwordConfigured = true;
  offeredId = 'wrong-host';
  const wrongHost = await command(true);
  assert.ok(wrongHost.code === 1 && !wrongHost.output && wrongHost.errors.includes('IDENTITY'));
  assert.ok(!wrongHost.errors.includes('#offer=') && !wrongHost.errors.includes(offeredId));
});

test('only active, locally bound private LAN addresses are opt-in and routes are bounded', async () => {
  const { selectHostRoutes } = await import('../src/host-routes.ts');
  const addresses = ['192.168.3.2', '10.0.0.7', '172.31.1.1', '172.32.2.3', '100.64.1.7', '203.0.113.7'];
  const extraListeners = addresses.map(address => ({ address: address + ':6767', state: 'listening' }));
  extraListeners.push({ address: '10.1.1.2:6767', state: 'listening' }, { address: '10.0.0.7:4321', state: 'waiting' });
  const status = { listen, extraListeners, tailscale };
  const tail = { host: tailscale.ip, port: 6767, useTLS: false };
  assert.deepEqual(selectHostRoutes(status, addresses, {}), [tail]);
  assert.deepEqual(selectHostRoutes(status, [], {}), []);
  for (const snapshot of [{ BackendState: 'Stopped' },
    { BackendState: 'Running', Self: { TailscaleIPs: ['100.64.0.42'] } }]) {
    assert.deepEqual(selectHostRoutes(status, addresses, {}, { status: snapshot, serve: undefined }), []);
  }
  assert.deepEqual(selectHostRoutes({ listen }, addresses, {}), []);
  assert.deepEqual(selectHostRoutes(status, addresses, { lan: true }, undefined, 'Desk.local'), [
    tail, { host: 'desk.local', port: 6767, useTLS: false },
  ]);
  assert.throws(() => selectHostRoutes({ listen }, addresses, { lan: true }), /LAN/);
  assert.throws(() => selectHostRoutes({ listen }, addresses, { tailscale: true }), /TAILSCALE/);
  const many = Array.from({ length: 15 }, (_, i) => '10.1.1.' + (i + 1));
  assert.throws(() => selectHostRoutes(status, addresses, { lan: true }, undefined, 'desk.example.com'), /LAN/);
  const routes = selectHostRoutes({ listen, tailscale,
    extraListeners: many.map((ip, i) => ({ address: ip + ':' + (6767 + i), state: 'listening' })),
  }, [...many, tailscale.ip], { lan: true }, undefined, 'desk');
  assert.equal(routes.length, 8);
  assert.deepEqual(routes[0], tail);
});

test('Serve must route this device’s HTTPS endpoint to this Paseo listener without public Funnel', async () => {
  const { selectHostRoutes } = await import('../src/host-routes.ts');
  const host = 'desk.demo.ts.net';
  const status = { BackendState: 'Running', Self: { DNSName: host + '.', TailscaleIPs: [tailscale.ip] } };
  const serve = {
    TCP: { '443': { HTTPS: true } },
    Web: { [host + ':443']: { Handlers: { '/': { Proxy: 'http://' + listen } } } },
  };
  const options = { tailscale: true };
  const select = (proxy: unknown, target = listen) =>
    selectHostRoutes({ listen: target }, [tailscale.ip], options, { status, serve: proxy });
  assert.deepEqual(select(serve), [{ host, port: 443, useTLS: true }]);
  assert.throws(() => select(serve, '127.0.0.1:9999'), /TAILSCALE/);
  assert.throws(() => select({ ...serve, AllowFunnel: { [host + ':443']: true } }), /TAILSCALE/);
  assert.throws(() => select({ ...serve, TCP: {} }), /TAILSCALE/);
  assert.throws(() => selectHostRoutes({ listen }, [], options, {
    status: { ...status, BackendState: 'Stopped' }, serve,
  }), /TAILSCALE/);
});

test('Bonjour probes only the private listener on a multi-interface Mac', async () => {
  const { bonjourProbeAddress } = await import('../src/host-routes.ts');
  const wifi = '192.168.4.5';
  const owned = ['127.0.0.1', '169.254.10.5', '10.2.3.4', wifi];
  const status = { listen: '127.0.0.1:6789', extraListeners: [
    { state: 'listening', address: wifi + ':6789' },
  ] };
  assert.equal(bonjourProbeAddress(status, owned, owned, 6789), wifi);
  assert.equal(bonjourProbeAddress({ listen: '0.0.0.0:6789' }, owned, owned, 6789), '10.2.3.4');
  for (const other of ['192.168.4.99', '169.254.10.6', '127.0.0.2', '203.0.113.5', '100.66.1.1']) {
    assert.throws(() => bonjourProbeAddress(status, owned, [wifi, other], 6789), /NAME_MISMATCH/);
  }
  assert.throws(() => bonjourProbeAddress(status, [...owned, '203.0.113.1'], [wifi, '203.0.113.1'], 6789), /NAME_MISMATCH/);
  assert.throws(() => bonjourProbeAddress(status, owned, owned.slice(0, 3), 6789), /NAME_MISMATCH/);
  assert.throws(() => bonjourProbeAddress(status, owned, owned, 6790), /NAME_MISMATCH/);
});
