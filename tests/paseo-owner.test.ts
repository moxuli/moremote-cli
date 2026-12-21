import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { diagnoseHost } from '../src/host-doctor.ts';
import { once } from 'node:events';
import { readFile, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { wrapSessionMessage } from '@getpaseo/protocol/messages';
import { paseoConnection } from '../src/paseo-connection.ts';
import { OfficialClient } from '../src/official-client.ts';
import { openLocalClient } from '../src/host-code.ts';
import { saveConfig, type Config } from '../src/config.ts';
import { runRuntime } from '../src/runtime.ts';
import { requestControl } from '../src/control.ts';

test('local Paseo authentication across the 0.22 upgrade', { timeout: 25000 }, async t => {
  const windows = process.platform === 'win32';
  const root = await mkdtemp(join(windows ? tmpdir() : '/tmp', 'mr-owner-'));
  const digest = createHash('sha256').update(root).digest('hex').slice(0,16);
  const endpoint = windows ? '\\\\.\\pipe\\paseo-owner-' + randomBytes(16).toString('hex')
    : join(root, 'owner-' + digest + '.sock');
  const config: Config = { version: 1, clientId: 'moremote-cli-' + randomUUID(), paseoHome: root,
    allowLoopbackHttp: false, pairs: [], cloudEnabled: false, paseoStartup: 'external' };
  const tcp = new WebSocketServer({host:'127.0.0.1', port:0});
  await once(tcp,'listening');
  const address = tcp.address();
  assert.ok(address && typeof address !== 'string');
  const listen = '127.0.0.1:' + address.port;
  const http = createServer();
  const owner = new WebSocketServer({server:http});
  http.listen(endpoint);
  await once(http,'listening');
  if (!windows) { await chmod(root,0o700); await chmod(endpoint,0o600); }
  const previous = process.env.PASEO_PASSWORD;
  delete process.env.PASEO_PASSWORD;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_PASSWORD;
    else process.env.PASEO_PASSWORD = previous;
    for (const wss of [tcp,owner]) {
      for (const connection of wss.clients) connection.terminate();
      wss.close();
    }
    await new Promise<void>(resolve => http.close(() => resolve()));
    await rm(root,{recursive:true,force:true});
  });
  const serverId = randomUUID();
  const legacy = randomBytes(32).toString('base64url');
  let upgraded = false, denied = 0, subscriptions = 0;
  const lock = {pid:process.pid, serverId, listen};
  const publish = async (fields:object) => writeFile(join(root,'paseo.pid'),JSON.stringify({...lock,...fields}));
  for (const server of [tcp,owner]) server.on('connection',(socket,request) => {
    const reply = (message:unknown) => socket.send(JSON.stringify(wrapSessionMessage(message)));
    socket.on('message',data => {
      const frame = JSON.parse(data.toString());
      if (frame.type === 'hello') {
        if (server === tcp && (upgraded || frame.auth?.token !== legacy)) {
          denied++;
          socket.close(4401,'Password required');
          return;
        }
        if (server === owner) assert.ok(!frame.auth && !request.headers.authorization && !request.headers['sec-websocket-protocol']);
        reply({type:'status',payload:{status:'server_info',serverId,hostname:'fixture',
          features:{explicitEventSubscriptions:true,ownedSubscriptions:true}}});
      } else if (frame.type === 'session') {
        const m = frame.message;
        if (m.type === 'session.events.set_subscription.request') {
          subscriptions++;
          reply({type:'session.events.set_subscription.response',payload:{requestId:m.requestId,subscriptionId:'events'}});
        } else if (m.type === 'fetch_agents_request') {
          reply({type:'fetch_agents_response',payload:{requestId:m.requestId,entries:[],
            pageInfo:{nextCursor:null,prevCursor:null,hasMore:false}}});
        } else if (m.type === 'subscription.release.request') {
          reply({type:'subscription.release.response',payload:{requestId:m.requestId,subscriptionId:m.subscriptionId}});
        }
      }
    });
  });
  const subscribe = async (options=config) => {
    const client = new OfficialClient(options);
    try { await client.connect(); } finally { await client.close(); }
  };
  await t.test('0.21 authenticates over the original listener', async () => {
    await publish({});
    await writeFile(join(root,'local-credential'),legacy);
    await subscribe();
    assert.equal(subscriptions,1);
  });
  upgraded = true;
  await publish({ownerEndpoint:endpoint});
  await t.test('0.22 subscribes over owner IPC even when TCP requires a password',async () => {
    process.env.PASEO_PASSWORD = randomUUID();
    try {
      await subscribe();
      const doctor = openLocalClient(config);
      try { await doctor.connect(); } finally { await doctor.sdk.close(); }
      assert.equal(denied,0);
      assert.equal(subscriptions,2);
    } finally { delete process.env.PASEO_PASSWORD; }
  });
  await t.test('an explicit target still uses its selected transport',async () => {
    await assert.rejects(subscribe({...config,target:listen}),{name:'DaemonAuthenticationError'});
  });
  await t.test('a pipe target cannot silently connect to localhost TCP',async () => {
    assert.throws(()=>paseoConnection({...config,target:'pipe://localhost'}),/INVALID_PASEO_PIPE/);
    if (windows) {
      await subscribe({...config,target:endpoint});
      await subscribe({...config,target:'pipe://'+endpoint});
    }
  });
  await t.test('owner pipe permission failures reach status and doctor without leaking the path',async context => {
    // Simulate a kernel denial before the SDK replaces the socket error with a disconnect.
    const original = Socket.prototype.connect;
    let code = 'EPERM';
    const blocked = context.mock.method(Socket.prototype,'connect',function(this:Socket,...args:unknown[]) {
      const options = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (options?.path !== endpoint) return Reflect.apply(original,this,args);
      queueMicrotask(()=>this.destroy(Object.assign(Error('private fixture '+endpoint),{code})));
      return this;
    });
    const dir = await mkdtemp(join(windows ? tmpdir() : '/tmp','mr-denied-'));
    context.after(() => rm(dir,{recursive:true,force:true}));
    await saveConfig(dir,config);
    const running = runRuntime(dir);
    try {
      let status;
      for (let i=0; i<150; i++) {
        status = await requestControl(dir,'status').catch(()=>null);
        if (status?.lastError) break;
        await sleep(30);
      }
      assert.equal(status?.lastError,'PASEO_OWNER_IPC_ACCESS_DENIED');
      assert.equal(status.stage,'access-denied');
      assert.equal(status.eventSubscriptionReady,false);
      assert.match(String(status.hint),/administrator/);
      assert.ok(!JSON.stringify(status).includes('private fixture'));
      code = 'EACCES';
      const diagnosis = await diagnoseHost(config,'fixture',false);
      assert.equal(diagnosis.issue,'PASEO_OWNER_IPC_ACCESS_DENIED');
      assert.ok(!JSON.stringify(diagnosis).includes('private fixture'));
      code = 'ENOENT';
      assert.equal((await diagnoseHost(config,'fixture',false)).issue,'LOCAL_STATUS_UNAVAILABLE');
      blocked.mock.restore();
      for (let i=0;i<200;i++) {
        status = await requestControl(dir,'status').catch(()=>null);
        if (status?.stage === 'local-only') break;
        await sleep(50);
      }
      assert.equal(status?.eventSubscriptionReady,true);
      assert.equal(status.lastError,null);
      assert.equal(status.hint,undefined);
    } finally { await requestControl(dir,'stop'); await running; }
  });
  await t.test('a matching Linux boot survives suspended time', {skip:process.platform!=='linux'},async () => {
    const bootId = (await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
    await publish({bootId});
    await writeFile(join(root,'worker-owner-endpoint.json'),JSON.stringify({
      pid:process.pid,supervisorPid:lock.pid,serverId,ownerEndpoint:endpoint,startedAt:new Date(0).toISOString(),bootId
    }));
    await subscribe();
    await rm(join(root,'worker-owner-endpoint.json'));
  });
  await t.test('unsafe owner advertisements never redirect to TCP',async () => {
    await publish({ownerEndpoint:listen});
    await assert.rejects(subscribe(),/INVALID_PASEO_OWNER_ENDPOINT/);
  });
  await t.test('a live upgraded worker can advertise IPC behind an older supervisor',async () => {
    await publish({});
    await writeFile(join(root,'worker-owner-endpoint.json'),JSON.stringify({
      pid:process.pid,supervisorPid:lock.pid,serverId,ownerEndpoint:endpoint,startedAt:new Date().toISOString()
    }));
    await subscribe();
    await rm(join(root,'worker-owner-endpoint.json'));
  });
  await t.test('stale worker metadata cannot displace the current listener',async () => {
    await writeFile(join(root,'worker-owner-endpoint.json'),JSON.stringify({
      pid:process.pid,supervisorPid:lock.pid,serverId:randomUUID(),ownerEndpoint:endpoint,startedAt:new Date().toISOString()
    }));
    await assert.rejects(subscribe(),{name:'DaemonAuthenticationError'});
    await rm(join(root,'worker-owner-endpoint.json'));
  });
  await t.test('runtime reports IPC after the event subscription is acknowledged', async () => {
    await publish({ownerEndpoint:endpoint});
    const dir = await mkdtemp(join(windows ? tmpdir() : '/tmp','mr-comp-'));
    t.after(() => rm(dir,{recursive:true,force:true}));
    await saveConfig(dir,config);
    const running = runRuntime(dir);
    try {
      for (let i=0; i<150; i++) {
        const status = await requestControl(dir,'status').catch(()=>null);
        if (status?.stage === 'local-only') {
          assert.equal(status.paseoTransport,'owner-ipc');
          assert.equal(status.eventSubscriptionReady,true);
          assert.equal(status.lastError,null);
          return;
        }
        await sleep(30);
      }
      assert.fail('missing connected status');
    } finally { await requestControl(dir,'stop'); await running; }
  });
  await t.test('4401 reaches runtime status as a redacted authentication failure', async () => {
    const dir = await mkdtemp(join(windows ? tmpdir() : '/tmp','mr-comp-'));
    t.after(() => rm(dir,{recursive:true,force:true}));
    await saveConfig(dir,{...config,target:listen});
    const running = runRuntime(dir);
    try {
      for (let i=0; i<100; i++) {
        const status = await requestControl(dir,'status').catch(()=>null);
        if (status?.lastError) {
          assert.equal(status.lastError,'PASEO_PASSWORD_REQUIRED');
          assert.equal(status.stage,'authentication-failed');
          return;
        }
        await sleep(30);
      }
      assert.fail('missing failure status');
    } finally { await requestControl(dir,'stop'); await running; }
  });
});
