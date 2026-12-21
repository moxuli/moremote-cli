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

test('an upgrade releases the requester before the helper drains the old service',async t=>{
 const f=await fixture(t);
 let complete!:()=>Promise<unknown>;
 const {finishPermission}=await import('../src/windows-permission.ts');
 f.deps.request=async (_mode,attempt)=>{
  complete=()=>finishPermission(f.dir,attempt,'granted');
  return 'started';
 };
 assert.equal((await f.run('upgrade')).state,'pending');
 assert.equal(readPermission(f.dir),'pending');
 await complete();
 assert.equal(readPermission(f.dir),'granted');
});
test('an existing highest-level task can be repaired by explicit setup only',async t=>{
 const f=await fixture(t,{...limited,task:'highest'});
 assert.equal((await f.run('upgrade')).state,'granted');
 assert.deepEqual(f.calls,[]);
 assert.equal((await f.run()).state,'granted');
 assert.deepEqual(f.calls,['prepare','setup']);
});
test('only a committed upgrade with enabled notifications can ask',async()=>{
 const {eligibleUpgrade}=await import('../src/windows-permission.ts');
 const state={enabled:true,active:'0.2.1',previous:'0.2.0'};
 const cfg={cloudEnabled:true};
 assert.ok(eligibleUpgrade(state,'0.2.1',cfg));
 for(const change of [{enabled:false},{active:'0.2.0'},{previous:'0.2.1'},{activating:'0.2.1'},{failed:'0.2.1'},{pending:'0.2.2'}])
  assert.equal(eligibleUpgrade({...state,...change},'0.2.1',cfg),false);
 assert.equal(eligibleUpgrade(state,'0.2.1',{cloudEnabled:false}),false);
 assert.equal(eligibleUpgrade(state,'0.2.1',{...cfg,target:'localhost:6767'}),false);
});
test('an elevated or unverified Windows process never starts Paseo',async()=>{
 const {allowPaseoStartup}=await import('../src/windows-notifications.ts');
 assert.equal(await allowPaseoStartup('win32',async()=>true),false);
 assert.equal(await allowPaseoStartup('win32',async()=>{throw Error()}),false);
 assert.equal(await allowPaseoStartup('win32',async()=>false),true);
 assert.equal(await allowPaseoStartup('darwin',async()=>{throw Error()}),true);
});

test('a normal worker never requests UAC to repair an existing highest task',async()=>{
 const {normalTaskRepair}=await import('../src/windows-permission.ts');
 assert.equal(normalTaskRepair('limited','highest',false),'manual-repair');
 assert.equal(normalTaskRepair('elevated','highest',false),'restore-limited');
 assert.equal(normalTaskRepair('limited','highest',true),'ready');
 assert.equal(normalTaskRepair('limited','limited',false),'ordinary');
});
test('a limited legacy version cannot be selected for elevated Windows startup',async t=>{
 const {compatibleEntry}=await import('../src/updater.ts');
 const {writeFile}=await import('node:fs/promises');
 const f=await fixture(t);
 const path=join(f.dir,'bin','fixture.js');
 const moremote={updateProtocol:1,journalSchema:1,wireProtocol:1};
 await writeFile(join(f.dir,'package.json'),JSON.stringify({moremote}));
 assert.equal(await compatibleEntry(path,true),false);
 assert.equal(await compatibleEntry(path,false),true);
 await writeFile(join(f.dir,'package.json'),JSON.stringify({moremote:{...moremote,windowsNotificationPermission:1}}));
 assert.equal(await compatibleEntry(path,true),true);
});
test('Windows status still shows refusal when the prior runtime cannot be queried',async t=>{
 const {controlStatus}=await import('../src/windows-notifications.ts');
 const f=await fixture(t,limited,'declined');
 await f.run();
 const query=async()=>{throw Error('sensitive fixture path')};
 const result=await controlStatus(f.dir,'win32',query);
 assert.equal(result.runtime,null);
 assert.equal(result.runtimeUnavailable,true);
 assert.equal(result.notificationPermission.state,'declined');
 assert.ok(!JSON.stringify(result).includes('sensitive'));
 await assert.rejects(controlStatus(f.dir,'linux',query));
});

test('an upgrade queued during consent cancels promotion, and a safe promotion pins the guarded bootstrap',async t=>{
 const {withGuardedUpgrade}=await import('../src/windows-permission.ts');
 const {initialUpdateState,writeUpdateState,readUpdateState,updateLock}=await import('../src/update-state.ts');
 const {privateManagedDirectory,saveConfig,loadConfig}=await import('../src/config.ts');
 const {mkdir,writeFile}=await import('node:fs/promises');
 const {dir}=await fixture(t);
 const version='0.2.1',root=join(dir,'managed');
 await privateManagedDirectory(root);
 await saveConfig(dir,{...await loadConfig(dir),cloudEnabled:true});
 const pkg=join(root,'versions',version,'node_modules','@moxuli','moremote');
 for(const sub of ['bin','dist'])await mkdir(join(pkg,sub),{recursive:true,mode:0o700});
 const entry=join(pkg,'bin','moremote-service.js');
 for(const name of [entry,join(pkg,'bin','moremote-cli.js'),join(pkg,'dist','cli.js')])await writeFile(name,'',{mode:0o600});
 const manifest={name:'@moxuli/moremote',version,moremote:{updateProtocol:1,wireProtocol:1,journalSchema:1,windowsNotificationPermission:1}};
 await writeFile(join(pkg,'package.json'),JSON.stringify(manifest),{mode:0o600});
 const state={...initialUpdateState('0.1.5'),active:version,previous:'0.1.23'};
 let applied=0;
 const promote=()=>withGuardedUpgrade(dir,version,async target=>{
  assert.equal(target,entry);
  await assert.rejects(updateLock(dir,async()=>{}),/UPDATE_BUSY/);
  applied++;
 });
 writeUpdateState(dir,{...state,pending:'0.1.23'});
 await assert.rejects(promote(),/UPGRADE_CHANGED/);
 assert.equal(readUpdateState(dir)?.bootstrap,'0.1.5');
 assert.equal(applied,0);
 writeUpdateState(dir,state);
 await promote();
 assert.equal(applied,1);
 assert.equal(readUpdateState(dir)?.bootstrap,version);
});
