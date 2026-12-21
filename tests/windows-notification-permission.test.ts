import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {privateDirectory} from '../src/config.ts';
import {permissionFlow,readPermission,notificationStatus,type Probe,type PermissionDeps} from '../src/windows-permission.ts';

const limited:Probe={worker:'elevated',caller:'limited',task:'limited'};
async function fixture(t:any, probe:Probe=limited, consent:'approved'|'declined'|'failed'='approved'){
 const dir=await mkdtemp(join(tmpdir(),'mr-permission-'));
 await privateDirectory(dir);
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const calls:string[]=[];
 const deps:PermissionDeps={
  inspect:async()=>probe,
  prepare:async()=>{calls.push('prepare')},
  request:async mode=>{calls.push(mode);return consent},
 };
 return {dir,calls,deps,run:(mode:'setup'|'upgrade'='setup')=>permissionFlow(dir,mode,deps)};
}

test('elevated Paseo requests one setup approval and reports the verified result',async t=>{
 const f=await fixture(t);
 assert.equal((await f.run()).state,'granted');
 assert.deepEqual(f.calls,['prepare','setup']);
 assert.equal(readPermission(f.dir),'granted');
});
test('a normal daemon never prompts even in an administrator shell',async t=>{
 for(const caller of ['limited','elevated'] as const){
  const f=await fixture(t,{...limited,caller,worker:'normal'});
  assert.equal((await f.run()).state,'ordinary');
  assert.equal((await f.run('upgrade')).state,'ordinary');
  assert.deepEqual(f.calls,[]);
 }
});
test('refusal is durable, does not change a task, and stops repeated upgrade prompts',async t=>{
 const f=await fixture(t,limited,'declined');
 assert.equal((await f.run('upgrade')).state,'declined');
 assert.equal((await f.run('upgrade')).state,'declined');
 assert.deepEqual(f.calls,['upgrade']);
 const status=notificationStatus(readPermission(f.dir),{stage:'access-denied'});
 assert.equal(status.code,'PASEO_NOTIFICATION_PERMISSION_REQUIRED');
 assert.match(status.hint!,/administrator/);
 assert.equal(notificationStatus(readPermission(f.dir),{eventSubscriptionReady:true,paseoTransport:'owner-ipc'}).state,'ready');
});
test('a fresh refusal leaves setup incomplete and only explicit setup can retry',async t=>{
 const f=await fixture(t,{...limited,task:'absent'},'declined');
 assert.equal((await f.run()).state,'declined');
 assert.equal(readPermission(f.dir),'declined');
 assert.deepEqual(f.calls,['prepare','setup']);
 f.deps.request=async()=> 'approved';
 assert.equal((await f.run()).state,'granted');
});
test('no upgrade prompt for missing, modified or already elevated tasks',async t=>{
 for(const task of ['absent','modified','highest'] as const){
  const f=await fixture(t,{...limited,task});
  await f.run('upgrade');
  assert.deepEqual(f.calls,[]);
 }
});
test('ambiguous elevation and failures never imply approval',async t=>{
 const f=await fixture(t,{...limited,worker:'unknown'});
 assert.equal((await f.run()).state,'unknown');
 assert.deepEqual(f.calls,[]);
 const error=await fixture(t,limited,'failed');
 assert.equal((await error.run('upgrade')).state,'failed');
 assert.equal((await error.run('upgrade')).state,'failed');
 assert.deepEqual(error.calls,['upgrade']);
});
test('concurrent activation and setup share a single permission request',async t=>{
 const f=await fixture(t);
 const gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>();
 f.deps.request=async mode=>{f.calls.push(mode);started.resolve();await gate.promise;return 'approved'};
 const active=f.run('upgrade');
 await started.promise;
 assert.equal((await f.run()).state,'pending');
 gate.resolve();
 assert.equal((await active).state,'granted');
 assert.deepEqual(f.calls,['upgrade']);
});
