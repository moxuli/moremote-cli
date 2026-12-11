import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,lstat,symlink,readFile,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {absentServiceManager} from './service-manager-fixture.ts';

async function fixture(home:string){
 const manager=await absentServiceManager(home);
 assert.equal(new URL(manager.preload).protocol,'file:');
 const cli=(args:string[])=>new Promise<{code:number|null;out:string;error:string}>((resolve,reject)=>{
  const child=spawn(process.execPath,['--import','tsx','--import',manager.preload,'src/cli.ts',...args],{cwd:new URL('..',import.meta.url),env:{...process.env,HOME:home,USERPROFILE:home,LOCALAPPDATA:home,XDG_CONFIG_HOME:join(home,'config'),XDG_STATE_HOME:join(home,'statebase'),PASEO_HOME:join(home,'paseo'),PASEO_PASSWORD:'',MOREMOTE_CLI_HOME:join(home,'state')},stdio:['ignore','pipe','pipe'],timeout:15000,killSignal:'SIGKILL'});
  let out='',error='';child.stdout.on('data',chunk=>{out+=chunk});child.stderr.on('data',chunk=>{error+=chunk});
  child.once('error',reject);child.once('close',code=>resolve({code,out,error}));
 });
 return {cli,verify:manager.verify};
}

test('actual CLI configuration and diagnostics remain independent and redact target credentials',async()=>{
 const home=await mkdtemp(join(tmpdir(),'moremote-cli-'));
 try{
  const f=await fixture(home),result=await f.cli(['configure','--target','tcp://127.0.0.1:6767?password=synthetic-secret']);assert.equal(result.code,0,result.error);
  const saved=JSON.parse(await readFile(join(home,'state','config.json'),'utf8'));assert.equal(saved.cloudEnabled,false);
  const check=await f.cli(['check']);assert.equal(check.code,0,check.error);
  const status=await f.cli(['status']);assert.equal(status.code,0,status.error);assert.doesNotMatch(status.out,/synthetic-secret|paseoHome|rootKey|hostToken/);
  assert.equal(JSON.parse(status.out).runtime,null);assert.deepEqual(JSON.parse(status.out).service,{owned:false,registration:'absent'});
  await f.verify();
 }finally{await rm(home,{recursive:true,force:true})}
});

test('actual lifecycle commands preserve official-like foreign data and demand explicit registration/update consent',async()=>{
 const home=await mkdtemp(join(tmpdir(),'moremote-cli-own-'));
 try{
  const f=await fixture(home),foreign=join(home,'official');await mkdir(foreign);await writeFile(join(foreign,'paseo.pid'),'synthetic-official-state');
  const denied=await f.cli(['uninstall','--yes','--purge','--data-dir',foreign]);assert.notEqual(denied.code,0);assert.equal(await readFile(join(foreign,'paseo.pid'),'utf8'),'synthetic-official-state');
  for(const args of [['service-install'],['update','--version','0.1.0']]){
   const result=await f.cli(args);assert.notEqual(result.code,0);assert.match(result.error,/EXPLICIT_YES_REQUIRED|EXACT_VERSION_AND_YES_REQUIRED/);
  }
  for(const args of [['configure','--target','127.0.0.1:6767'],['cloud-disable'],['stop'],['uninstall','--yes']]){
   const result=await f.cli(args);assert.equal(result.code,0,result.error);
  }
  assert.equal(JSON.parse(await readFile(join(home,'state','config.json'),'utf8')).cloudEnabled,false);
  const purged=await f.cli(['uninstall','--yes','--purge']);assert.equal(purged.code,0,purged.error);
  await assert.rejects(readFile(join(home,'state','config.json'),'utf8'));assert.equal(await readFile(join(foreign,'paseo.pid'),'utf8'),'synthetic-official-state');
  await f.verify();
 }finally{await rm(home,{recursive:true,force:true})}
});

test('startup ownership persists independently of endpoint and pairing identity', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mr-start-'));
  try {
    const f = await fixture(home);
    const configPath = join(home, 'state', 'config.json');
    const configure = (mode: string) => f.cli(['configure', '--paseo-startup', mode]);
    const policy = async () => JSON.parse((await f.cli(['status'])).out).paseoStartup;
    assert.equal((await f.cli(['configure'])).code, 0);
    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    saved.daemonServerId = 'srv_pinned';
    saved.pairs = [{
      pairId: '11111111-1111-4111-8111-111111111111', active: true,
      daemonServerId: saved.daemonServerId,
      rootKey: Buffer.alloc(32, 4).toString('base64url'),
      hostToken: Buffer.alloc(32, 7).toString('base64url'),
    }];
    await writeFile(configPath, JSON.stringify(saved));
    const external = await configure('external');
    assert.equal(external.code, 0, external.error);
    assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), { ...saved, paseoStartup: 'external' });
    assert.equal(await policy(), 'external');
    const original = await lstat(configPath);
    const uninstalled = await f.cli(['uninstall', '--yes']);
    assert.equal(uninstalled.code, 0, uninstalled.error);
    assert.equal((await lstat(configPath)).ino, original.ino, 'an uninstall must not rewrite paired configuration');
    assert.notEqual((await configure('typo')).code, 0);
    assert.equal(await policy(), 'external');
    assert.equal((await configure('companion')).code, 0);
    assert.equal(await policy(), 'companion');
    assert.notEqual((await f.cli(['configure', '--target', '127.0.0.1:12345'])).code, 0);
    await writeFile(configPath, JSON.stringify({ ...saved, pairs: [] }));
    assert.equal((await f.cli(['configure', '--target', '127.0.0.1:12345'])).code, 0);
    assert.equal(await policy(), 'external');
    await writeFile(configPath, JSON.stringify({ ...saved, paseoStartup: false }));
    assert.notEqual((await f.cli(['check'])).code, 0);
    await f.verify();
  } finally {
    await rm(home, {recursive:true, force:true});
  }
});

test('refused configuration never creates a companion directory inside Paseo', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mr-overlap-'));
  try {
    const f = await fixture(home);
    const official = join(home, 'official');
    const state = join(official, 'child');
    await mkdir(official);
    const result = await f.cli(['configure', '--data-dir', state, '--paseo-home', official]);
    assert.notEqual(result.code, 0);
    assert.match(result.error, /OFFICIAL_DATA_OVERLAP/);
    await assert.rejects(lstat(state), {code:'ENOENT'});
    const alias = join(home, 'alias');
    await symlink(official, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const viaAlias = await f.cli(['configure', '--data-dir', join(alias, 'child'), '--paseo-home', official]);
    assert.match(viaAlias.error, /OFFICIAL_DATA_OVERLAP/);
    await assert.rejects(lstat(state), {code:'ENOENT'});
    const reversed = await f.cli(['configure', '--data-dir', state, '--paseo-home', join(alias, 'child','future')]);
    assert.match(reversed.error, /OFFICIAL_DATA_OVERLAP/);
    await assert.rejects(lstat(state), {code:'ENOENT'});
    await f.verify();
  } finally {
    await rm(home, {recursive:true, force:true});
  }
});

test('an unavailable Paseo home never prevents companion shutdown or cloud disable', {skip:process.platform==='win32'}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'mr-stop-'));
  try {
    const f=await fixture(home);
    const paseo=join(home,'paseo');
    assert.equal((await f.cli(['configure','--paseo-startup','external'])).code,0);
    const configPath=join(home,'state','config.json');
    const initial=JSON.parse(await readFile(configPath,'utf8'));
    const pairId='22222222-2222-4222-8222-222222222222';
    initial.pairs=[{pairId,active:true,apiOrigin:'http://127.0.0.1:1',
      rootKey:Buffer.alloc(32,2).toString('base64url'),hostToken:Buffer.alloc(32,3).toString('base64url')}];
    initial.allowLoopbackHttp=true;
    await writeFile(configPath,JSON.stringify(initial));
    await symlink(paseo,paseo);
    const retarget=['configure','--paseo-home',join(home,'new-paseo')];
    assert.notEqual((await f.cli(retarget)).code,0);
    // Cloud is deliberately unavailable. The local revocation must still commit.
    await f.cli(['unpair','--pair-id',pairId]);
    const revoked=JSON.parse(await readFile(configPath,'utf8'));
    assert.equal(revoked.pairs[0].active,false);
    assert.ok(revoked.pairs[0].revokedAt);
    await writeFile(configPath,JSON.stringify({...revoked,pairs:[]}));
    for(const command of ['stop','cloud-disable']) {
      const result=await f.cli([command]);
      assert.equal(result.code,0,result.error);
    }
    const saved=JSON.parse(await readFile(join(home,'state','config.json'),'utf8'));
    assert.equal(saved.cloudEnabled,false);
    assert.equal(saved.paseoStartup,'external');
    assert.equal((await f.cli(retarget)).code,0);
    assert.equal(JSON.parse(await readFile(configPath,'utf8')).paseoHome,retarget[2]);
    await f.verify();
  } finally {await rm(home,{recursive:true,force:true})}
});
