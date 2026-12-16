import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp,mkdir,writeFile,readFile,chmod,rm,symlink,lstat } from 'node:fs/promises';
import { join,dirname,relative } from 'node:path';
import { tmpdir } from 'node:os';
import { installService,managedEntry,migrateWindowsLoginRecovery,removeService,serviceDefinition,serviceStatus,stopService,updatePackage } from '../src/service.ts';
import type { ServiceDefinition } from '../src/service.ts';
import { windowsLoginRecoverySettings } from '../src/windows-login-recovery.ts';
import { assertTaskResource } from '../src/resources.ts';
import { assertTaskResource as retainedTaskResource } from './fixtures/published-0.1.1-resources.mjs';

const platforms=['darwin','linux','win32'];
const executableFixtures={skip:process.platform==='win32'?'POSIX executable manager fixtures; Windows task adapter is exercised on POSIX without native registration':false};
async function fixture(){
 const dir=await mkdtemp(join(tmpdir(),'moremote-cli-service-'));
 const bin=join(dir,'tools'),home=join(dir,'home'),data=join(dir,'data'),state=join(dir,'manager.json'),log=join(dir,'commands.jsonl');
 await Promise.all([mkdir(bin),mkdir(home),mkdir(data,{mode:0o700})]);
 const saved={PATH:process.env.PATH,XDG_CONFIG_HOME:process.env.XDG_CONFIG_HOME,npm_execpath:process.env.npm_execpath,SERVICE_FIXTURE:process.env.SERVICE_FIXTURE,SERVICE_LOG:process.env.SERVICE_LOG};
 process.env.PATH=bin;process.env.XDG_CONFIG_HOME=join(home,'.config');process.env.SERVICE_FIXTURE=state;process.env.SERVICE_LOG=log;
 const script=`#!${process.execPath}
const fs=require('node:fs');const path=require('node:path');
const args=process.argv.slice(2),program=path.basename(process.argv[1]);
fs.appendFileSync(process.env.SERVICE_LOG,JSON.stringify({program,args})+'\\n');
const state=JSON.parse(fs.readFileSync(process.env.SERVICE_FIXTURE,'utf8'));
if(state.error){console.error('manager unreachable');process.exit(1)}
if(program==='launchctl'&&args[0]==='print'){
 if(!state.registered){console.error('Could not find service "com.moremote.cli" in domain for user gui');process.exit(113)}
 console.log('gui/501/com.moremote.cli = {\\n path = '+state.path+'\\n}');
}else if(program==='systemctl'&&args.includes('show')){
 console.log('LoadState='+(state.registered?'loaded':'not-found')+'\\nActiveState='+(state.active?'active':'inactive')+'\\nFragmentPath='+(state.registered?state.path:''));
}else if(program==='powershell.exe'){
 if(args.includes('-EncodedCommand')&&typeof state.migrationReceipt==='string'){
  console.log(state.migrationReceipt);process.exit(0);
 }
 if(!state.registered)process.exit(3);
 console.log(state.content);
}else{
 if(program==='schtasks'&&args.includes('/Create')){
  state.importPath=args[args.indexOf('/XML')+1];
  state.importBytes=fs.readFileSync(state.importPath).toString('base64');
  if(state.createError){fs.writeFileSync(process.env.SERVICE_FIXTURE,JSON.stringify(state));process.exit(1)}
 }
 if(program==='schtasks'&&args.includes('/Run'))state.importPresentAtRun=fs.existsSync(state.importPath);
 if(args.includes('bootstrap')||args.includes('enable')||args.includes('/Create')){state.registered=true;state.active=true}
 if(args.includes('bootout'))state.registered=false;
 if(args.includes('stop')||args.includes('/End'))state.active=false;
 if(args.includes('disable')||args.includes('/Delete'))state.registered=false;
 fs.writeFileSync(process.env.SERVICE_FIXTURE,JSON.stringify(state));
}
`;
 for(const program of ['launchctl','systemctl','powershell.exe','schtasks']){const file=join(bin,program);await writeFile(file,script);await chmod(file,0o700)}
 const entry=join(dir,'moremote-cli.js');await writeFile(entry,'console.log("synthetic CLI");\n');
 async function select(platform:string,registered=false,options:{error?:boolean;createError?:boolean;path?:string;content?:string;migrationReceipt?:string}={}){
  const def=serviceDefinition(platform,home,process.execPath,entry,data);
  await writeFile(state,JSON.stringify({registered,active:registered,path:options.path??def.path,content:options.content??def.content,error:options.error??false,createError:options.createError??false,migrationReceipt:options.migrationReceipt}));
  return def;
 }
 async function commands(){try{return (await readFile(log,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))}catch(error){if(error instanceof Error&&'code' in error&&error.code==='ENOENT')return [];throw error}}
 async function close(){for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value}await rm(dir,{recursive:true,force:true})}
 return {dir,bin,home,data,state,entry,select,commands,close};
}
async function writeDefinition(def:ServiceDefinition){await mkdir(dirname(def.path),{recursive:true});await writeFile(def.path,def.content,{encoding:def.platform==='win32'?'utf16le':'utf8',mode:0o600})}

test('manager failure is unknown and stop/remove cannot claim success',executableFixtures,async()=>{
 const f=await fixture();try{for(const platform of platforms){
  const def=await f.select(platform,true,{error:true});await writeDefinition(def);
  const status=await serviceStatus(def);assert.equal(status.owned,true);assert.equal(status.registration,'unknown');
  await assert.rejects(stopService(def),/SERVICE_MANAGER_UNKNOWN/);await assert.rejects(removeService(def),/SERVICE_MANAGER_UNKNOWN/);
  assert.equal(await readFile(def.path,def.platform==='win32'?'utf16le':'utf8'),def.content);
 }
 // A missing executable is also unknown, not a confirmed absent registration.
 const def=await f.select('darwin');await rm(join(f.bin,'launchctl'));
 assert.equal((await serviceStatus(def)).registration,'unknown');await assert.rejects(stopService(def),/SERVICE_MANAGER_UNKNOWN/);
 }finally{await f.close()}
});

test('loaded registrations are inspected even when their local file is missing',executableFixtures,async()=>{
 const f=await fixture();try{for(const platform of platforms){
  const def=await f.select(platform,true);
  const status=await serviceStatus(def);assert.equal(status.owned,false);assert.equal(status.registration,'registered');
  await assert.rejects(stopService(def),/FOREIGN_SERVICE_REGISTRATION/);await assert.rejects(removeService(def),/FOREIGN_SERVICE_REGISTRATION/);
 }
 assert.equal((await f.commands()).filter(c=>c.args.includes('bootout')||c.args.includes('/End')||c.args.includes('stop')||c.args.includes('/Delete')).length,0);
 }finally{await f.close()}
});

test('confirmed absence differs from unavailable manager and native lifecycle uses argument arrays',executableFixtures,async()=>{
 const f=await fixture();try{for(const platform of platforms){
  const def=await f.select(platform);assert.deepEqual(await serviceStatus(def),{owned:false,registration:'absent'});
  await installService(def);assert.equal((await serviceStatus(def)).registration,'registered');
  if(platform==='win32'){
   const bytes=await readFile(def.path);
   assert.equal(bytes.toString('utf16le'),def.content);
   assertTaskResource(f.data,'win32');
  }
  await stopService(def);await removeService(def);await assert.rejects(lstat(def.path),{code:'ENOENT'});
 }
 const calls=await f.commands();assert.ok(calls.some(c=>c.program==='launchctl'&&c.args[0]==='bootstrap'));
 assert.ok(calls.some(c=>c.program==='systemctl'&&JSON.stringify(c.args)===JSON.stringify(['--user','enable','--now','moremote-cli.service'])));
 assert.ok(calls.some(c=>c.program==='schtasks'&&c.args.includes('/XML')&&c.args.includes('/Create')));
 }finally{await f.close()}
});

// Unchanged package/dist/resources.js from public @moxuli/moremote@0.1.1.
// SHA256: 1ee80f6bdab819e15da817038cecf46133b07d1a157663893a64112a2fdca13b
test('Windows native registration preserves unchanged public 0.1.1 reader compatibility',executableFixtures,async()=>{
 const f=await fixture();try{
  const def=await f.select('win32');
  await installService(def);
  retainedTaskResource(f.data,'win32');
  const manager=JSON.parse(await readFile(f.state,'utf8'));
  const imported=Buffer.from(manager.importBytes,'base64');
  assert.equal(imported.toString('utf16le'),'\uFEFF'+def.content);
  assert.notEqual(dirname(manager.importPath),f.data);
  assert.equal(manager.importPresentAtRun,false,'The transient native-import copy must be removed before runtime startup.');
  await assert.rejects(lstat(manager.importPath),{code:'ENOENT'});
  await stopService(def);await removeService(def);
 }finally{await f.close()}
});

test('failed Windows registration removes its import copy without starting a runtime',executableFixtures,async()=>{
 const f=await fixture();try{
  const def=await f.select('win32',false,{createError:true});
  await assert.rejects(installService(def),/COMMAND_FAILED_schtasks/);
  const manager=JSON.parse(await readFile(f.state,'utf8'));
  await assert.rejects(lstat(manager.importPath),{code:'ENOENT'});
  retainedTaskResource(f.data,'win32');
  assert.equal((await f.commands()).some(call=>call.program==='schtasks'&&call.args.includes('/Run')),false);
 }finally{await f.close()}
});

test('foreign manager registration cannot be stopped, removed or overwritten',executableFixtures,async()=>{
 const f=await fixture();try{for(const platform of platforms){
  const def=await f.select(platform,true,{path:join(f.dir,'foreign.service'),content:'<Task><RegistrationInfo><Description>foreign</Description></RegistrationInfo></Task>'});await writeDefinition(def);
  await assert.rejects(stopService(def),/FOREIGN_SERVICE_REGISTRATION/);await assert.rejects(removeService(def),/FOREIGN_SERVICE_REGISTRATION/);await assert.rejects(installService(def),/FOREIGN_SERVICE_REGISTRATION/);
  assert.equal(await readFile(def.path,def.platform==='win32'?'utf16le':'utf8'),def.content);
 }
 }finally{await f.close()}
});

test('canonical parent aliases retain exact owned native service management',executableFixtures,async()=>{
 const f=await fixture();try{for(const platform of ['darwin','linux']){
  const alias=join(f.dir,'home-alias-'+platform);await symlink(f.home,alias,'dir');
  const original=await f.select(platform);
  const reported=join(alias,relative(f.home,original.path));
  const def=await f.select(platform,true,{path:reported});await writeDefinition(def);
  assert.deepEqual(await serviceStatus(def),{owned:true,registration:'registered'});
  await stopService(def);await removeService(def);await assert.rejects(lstat(def.path),{code:'ENOENT'});
 }}finally{await f.close()}
});

test('a manager-reported leaf symlink never grants native service authority',executableFixtures,async()=>{
 const f=await fixture();try{for(const platform of ['darwin','linux']){
  const def=await f.select(platform);await writeDefinition(def);
  const alias=join(f.dir,'leaf-'+platform);await symlink(def.path,alias);
  await f.select(platform,true,{path:alias});
  await assert.rejects(stopService(def),/FOREIGN_SERVICE_REGISTRATION/);
  await assert.rejects(removeService(def),/FOREIGN_SERVICE_REGISTRATION/);
  assert.equal(await readFile(def.path,'utf8'),def.content);
 }
 assert.equal((await f.commands()).filter(c=>c.args.includes('bootout')||c.args.includes('stop')||c.args.includes('disable')).length,0);
 }finally{await f.close()}
});

test('service replacement changes only an existing owned file and rejects foreign collisions',executableFixtures,async()=>{
 const f=await fixture();try{for(const platform of platforms){
  const def=await f.select(platform);
  await mkdir(dirname(def.path),{recursive:true});await writeFile(def.path,'foreign file');
  await assert.rejects(installService(def),/FOREIGN_SERVICE_FILE/);assert.equal(await readFile(def.path,'utf8'),'foreign file');
  await rm(def.path);await writeDefinition(def);const before=await lstat(def.path);
  await installService(def);
  assert.equal(await readFile(def.path,platform==='win32'?'utf16le':'utf8'),def.content);
  const after=await lstat(def.path);assert.notEqual(after.ino,before.ino);assert.equal(after.isSymbolicLink(),false);
  if(process.platform!=='win32')assert.equal(after.mode&0o777,0o600);
 }}finally{await f.close()}
});

test('service installation rejects existing and dangling symlinks without external writes',executableFixtures,async()=>{
 const f=await fixture();try{for(const platform of platforms){for(const dangling of [false,true]){
  const def=await f.select(platform);const outside=join(f.dir,'outside-'+platform+'-'+dangling);await mkdir(dirname(def.path),{recursive:true});
  if(!dangling)await writeFile(outside,def.content,{encoding:platform==='win32'?'utf16le':'utf8'});
  await symlink(outside,def.path);await assert.rejects(installService(def),/FOREIGN_SERVICE_FILE/);
  assert.equal((await lstat(def.path)).isSymbolicLink(),true);
  if(dangling)await assert.rejects(lstat(outside),{code:'ENOENT'});else assert.equal(await readFile(outside,platform==='win32'?'utf16le':'utf8'),def.content);
  await rm(def.path);
 }} }finally{await f.close()}
});

test('managed updates preserve selected bytes and path across failure and a new verified version',async()=>{
 const f=await fixture();try{
 const npm=join(f.dir,'npm-cli.js');process.env.npm_execpath=npm;
 await writeFile(npm,`const fs=require('node:fs'),path=require('node:path');const args=process.argv.slice(2),prefix=args[args.indexOf('--prefix')+1],version=args.at(-1).split('@').at(-1),root=path.join(prefix,'node_modules','@moxuli','moremote');fs.mkdirSync(path.join(root,'bin'),{recursive:true});fs.mkdirSync(path.join(root,'dist'));fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'@moxuli/moremote',version:version==='2.0.0'?'0.0.0':version}));fs.writeFileSync(path.join(root,'bin','moremote-cli.js'),'installed '+version);fs.writeFileSync(path.join(root,'dist','cli.js'),'build '+version);if(version==='3.0.0')process.exit(1);`);
 const first=await updatePackage(f.data,'1.0.0');assert.equal(first,await managedEntry(f.data,'1.0.0'));
 const original=await readFile(first);const definition=serviceDefinition('darwin',f.home,process.execPath,first,f.data);await writeDefinition(definition);const registration=await readFile(definition.path);
 const installedFiles=[join(dirname(dirname(first)),'package.json'),join(dirname(dirname(first)),'dist','cli.js')];
 const installedBytes=await Promise.all(installedFiles.map(path=>readFile(path)));
 await assert.rejects(updatePackage(f.data,'2.0.0'),/UPDATE_IDENTITY_MISMATCH/);await assert.rejects(updatePackage(f.data,'3.0.0'));
 const next=await updatePackage(f.data,'4.0.0');assert.notEqual(first,next);assert.deepEqual(await readFile(first),original);assert.deepEqual(await readFile(definition.path),registration);
 assert.equal(await updatePackage(f.data,'1.0.0'),first);assert.deepEqual(await readFile(first),original);assert.equal(await readFile(next,'utf8'),'installed 4.0.0');
 assert.deepEqual(await Promise.all(installedFiles.map(path=>readFile(path))),installedBytes);
 await assert.rejects(managedEntry(f.data,'2.0.0'));await assert.rejects(managedEntry(f.data,'3.0.0'));await assert.rejects(updatePackage(f.data,'../1.0.0'),/EXACT_VERSION_REQUIRED/);
 }finally{await f.close()}
});

test('default subprocess capture does not leak npm or manager output before sanitized errors',()=>{
 const serviceURL=new URL('../src/service.ts',import.meta.url).href;
 for(const childSource of [
  "process.stdout.write('/synthetic/private/user/npm-path');process.stderr.write('/synthetic/private/user/service-path');process.exitCode=1;",
  "process.stdout.write('/synthetic/private/'.repeat(5000));process.exitCode=1;"
 ]){
  const runner=`import {command} from ${JSON.stringify(serviceURL)};try{await command(process.execPath,['-e',${JSON.stringify(childSource)}]);process.exitCode=2}catch{console.error('SANITIZED_FAILURE');process.exitCode=1}`;
  const result=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',runner],{cwd:new URL('../',import.meta.url),encoding:'utf8',timeout:10000});
  assert.equal(result.error,undefined);assert.equal(result.status,1);
  assert.doesNotMatch(result.stdout+result.stderr,/\/synthetic\/private\//,'Captured child paths must never reach the caller output.');
 }
});

test('linux installService attempts non-interactive loginctl enable-linger and preserves KillMode=process / AbandonProcessGroup isolation',executableFixtures,async()=>{
 const f=await fixture();try{
  const macDef=serviceDefinition('darwin',f.home,process.execPath,f.entry,f.data);
  assert.match(macDef.content,/<key>AbandonProcessGroup<\/key><true\/>/);
  const def=await f.select('linux',false);
  assert.match(def.content,/^KillMode=process$/m);
  const missingResult=await installService(def);
  assert.deepEqual(missingResult,{lingerEnabled:null});
  const loginctl=join(f.bin,'loginctl');
  await writeFile(loginctl,`#!${process.execPath}
const fs=require('node:fs');
fs.appendFileSync(process.env.SERVICE_LOG,JSON.stringify({program:'loginctl',args:process.argv.slice(2)})+'\\n');
process.exit(1);
`);
  await chmod(loginctl,0o700);
  const failedResult=await installService(def);
  assert.deepEqual(failedResult,{lingerEnabled:false});
  await writeFile(loginctl,`#!${process.execPath}
const fs=require('node:fs');
fs.appendFileSync(process.env.SERVICE_LOG,JSON.stringify({program:'loginctl',args:process.argv.slice(2)})+'\\n');
process.exit(0);
`);
  await chmod(loginctl,0o700);
  const okResult=await installService(def);
  assert.deepEqual(okResult,{lingerEnabled:true});
  const linger=(await f.commands()).filter(c=>c.program==='loginctl');
  assert.equal(linger.length,2);
  assert.equal(linger[0].args[0],'--no-ask-password');
  assert.equal(linger[0].args[1],'enable-linger');
 }finally{await f.close()}
});


test('Windows login task can run on battery and retries abnormal exits',()=>{
 const def=serviceDefinition('win32','fixture-home',process.execPath,'fixture-entry','fixture-data');
 assert.match(def.content,/<LogonTrigger>/);
 assert.match(def.content,/<LogonType>InteractiveToken<\/LogonType>/);
 assert.match(def.content,/<Command>[^<]*windows-launcher-[a-f0-9]{16}[^<]*moremote-service\.exe<\/Command>/i);
 assert.match(def.content,/<Arguments>&quot;[^<]+&quot; &quot;fixture-entry&quot; &quot;run&quot;/);
 assert.match(def.content,/<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
 assert.match(def.content,/<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
 assert.match(def.content,/<RestartOnFailure><Interval>PT1M<\/Interval><Count>3<\/Count><\/RestartOnFailure>/);
});

test('Windows repair skips customized actions even if the local record matches', executableFixtures, async()=>{
 const f=await fixture();
 try{
  const def=await f.select('win32',true);
  await migrateWindowsLoginRecovery(def);
  assert.deepEqual(await f.commands(),[]);
  const legacy=def.content.replace(windowsLoginRecoverySettings,'');
  await writeDefinition({...def,content:legacy.replace('<ExecutionTimeLimit>PT0S','<ExecutionTimeLimit>PT1H')});
  await migrateWindowsLoginRecovery(def);
  assert.deepEqual(await f.commands(),[]);
  for (const content of [legacy, legacy.replace(/<Command>.*?<\/Command>/, '<Command>C:\\custom.exe</Command>')]) {
   await writeDefinition({...def,content});
   await migrateWindowsLoginRecovery(def);
   assert.equal((await f.commands()).length,0);
   assert.equal(await readFile(def.path,'utf16le'),content);
  }
 }finally{await f.close()}
});


test('Windows startup adoption wraps the retained Node action only after Scheduler confirms it', executableFixtures, async()=>{
 const f=await fixture();
 try{
  const def=await f.select('win32',true,{migrationReceipt:''});
  const node='C:\\Tools\\node.exe',entry='C:\\MoRemote Kept\\bin\\moremote-service.js';
  const target=serviceDefinition('win32',f.home,node,entry,f.data);
  const legacy=target.content
   .replace(/<Command>.*?<\/Command>/,'<Command>'+node+'</Command>')
   .replace(/<Arguments>.*?<\/Arguments>/,'<Arguments>'+[entry,'run','--data-dir',f.data]
    .map(value=>'&quot;'+value+'&quot;').join(' ')+'</Arguments>');
  // An interrupted publication leaves the exact new action paired with
  // the old local record. A different action still has to be rejected.
  await writeDefinition({...def,content:legacy});
  await f.select('win32',true,{content:target.content.replace('node.exe','other.exe')});
  await assert.rejects(stopService(def),/FOREIGN_SERVICE_REGISTRATION/);
  await f.select('win32',true,{content:target.content});
  await stopService(def);
  assert.ok((await f.commands()).some(call=>call.program==='schtasks'&&call.args[0]==='/End'));
  await f.select('win32',true,{migrationReceipt:''});
  await writeDefinition({...def,content:legacy});
  await migrateWindowsLoginRecovery(def);
  assert.equal(await readFile(def.path,'utf16le'),legacy);
  const refused=(await f.commands()).find(call=>call.args.includes('-EncodedCommand'));
  const script=Buffer.from(refused.args[3],'base64').toString('utf16le');
  assert.match(script,/\$definition\.Actions\.Item\(1\)\.Path = \$target\.Actions\.Item\(1\)\.Path/);
  assert.match(script,/\$current\.Definition\.XmlText -cne \$original/);
  await f.select('win32',true,{migrationReceipt:'MOREMOTE_TASK_WINDOWLESS'});
  await writeDefinition({...def,content:legacy});
  await migrateWindowsLoginRecovery(def);
  assert.equal(await readFile(def.path,'utf16le'),target.content);
  const readBack=await readFile(def.path,'utf16le');
  await migrateWindowsLoginRecovery(def);
  assert.equal(await readFile(def.path,'utf16le'),readBack);
  assert.equal((await f.commands()).filter(call=>call.args.includes('-EncodedCommand')).length,2);
 }finally{await f.close()}
});

test('POSIX services retain only safe installer search directories, Windows inherits the logon environment',()=>{
 const env={PATH:'/first & second:/100%/$cost:/bin::relative:/bin:/bad\nline:/project/node_modules/.bin',PASEO_PASSWORD:'never-export'};
 const definition=(platform:string)=>serviceDefinition(platform,'/home/test','/bin/node','/cli.js','/state',env).content;
 const mac=definition('darwin'),linux=definition('linux'),windows=definition('win32');
 assert.match(mac,/<key>EnvironmentVariables<\/key><dict><key>MOREMOTE_INSTALL_PATH<\/key><string>\/first &amp; second:\/100%\/\$cost:\/bin<\/string>/);
 assert.ok(linux.includes('\nEnvironment="MOREMOTE_INSTALL_PATH=/first & second:/100%%/$cost:/bin"\n'));
 assert.match(windows,/<LogonType>InteractiveToken<\/LogonType>/);
 assert.doesNotMatch(windows,/MOREMOTE_INSTALL_PATH|first &/);
 for(const content of [mac,linux,windows])assert.doesNotMatch(content,/never-export|relative|bad|node_modules/);
});

for(const platform of platforms)test(platform+' reinstall refuses modified service files before manager mutation',executableFixtures,async()=>{
 const f=await fixture();
 try{
  const def=await f.select(platform,true);
  const customized=platform==='darwin'
   ? def.content.replace('</dict></plist>','<key>Custom</key><array><true/></array></dict></plist>')
   : platform==='linux'?def.content.replace('[Service]','[Service]\nEnvironment=USER_ADDED=yes')
   : def.content.replace('<Settings>','<Settings><Hidden>true</Hidden>');
  await writeDefinition({...def,content:customized});
  await assert.rejects(installService(def),/SERVICE_DEFINITION_MODIFIED/);
  assert.equal(await readFile(def.path,platform==='win32'?'utf16le':'utf8'),customized);
  assert.ok(!(await f.commands()).some(({args})=>args.some((arg:string)=>['bootout','stop','/End','/Create','enable','bootstrap'].includes(arg))));
 }finally{await f.close()}
});

test('stock legacy jobs can move to a new entry, but a hand-edited legacy PATH survives intact',executableFixtures,async()=>{
 const f=await fixture();
 try{
  for(const platform of ['darwin','linux']){
   const def=await f.select(platform);
   const old=serviceDefinition(platform,f.home,'/old/node','/old/bin/moremote-cli.js',f.data);
   const legacy=old.content.replace(/<key>EnvironmentVariables<\/key><dict>.*?<\/dict>|^Environment=.*\n/m,'')
    .replace(/<!-- moremote-sha256=\w+ -->\n|^# moremote-sha256=\w+\n/m,'');
   const edited=platform==='darwin'?legacy.replace('</dict></plist>','<key>EnvironmentVariables</key><dict><key>PATH</key><string>/kept</string></dict></dict></plist>')
    :legacy.replace('[Service]','[Service]\nEnvironment=PATH=/kept');
   await writeDefinition({...def,content:edited});
   await assert.rejects(installService(def),/SERVICE_DEFINITION_MODIFIED/);
   assert.equal(await readFile(def.path,'utf8'),edited);
   const wrapper=legacy.replace('/old/node','/old/custom-wrapper');
   await writeDefinition({...def,content:wrapper});
   await assert.rejects(installService(def),/SERVICE_DEFINITION_MODIFIED/);
   assert.equal(await readFile(def.path,'utf8'),wrapper);
   await writeDefinition({...def,content:legacy});
   await installService(def);
   assert.equal(await readFile(def.path,'utf8'),def.content);
   const updated=serviceDefinition(platform,f.home,process.execPath,f.entry,f.data,{PATH:'/next'});
   await installService(updated);
   assert.equal(await readFile(def.path,'utf8'),updated.content);
   const patched=updated.content.replace('/next','/user');
   await writeDefinition({...def,content:patched});
   await assert.rejects(installService(def),/SERVICE_DEFINITION_MODIFIED/);
   assert.equal(await readFile(def.path,'utf8'),patched);
  }
 }finally{await f.close()}
});

test('reinstall also refuses native-only task edits before stopping the Windows task',executableFixtures,async()=>{
 const f=await fixture();
 try{
  const def=await f.select('win32');
  await writeDefinition(def);
  const content=def.content.replace('<Settings>','<Settings><Hidden>true</Hidden>');
  await f.select('win32',true,{content});
  await assert.rejects(installService(def),/SERVICE_DEFINITION_MODIFIED/);
  assert.equal((await f.commands()).some(call=>call.program==='schtasks'),false);
  assert.equal(await readFile(def.path,'utf16le'),def.content);
 }finally{await f.close()}
});

test('a recognized older windowless launcher can be replaced across release hashes',executableFixtures,async()=>{
 const f=await fixture();
 try{
  const def=await f.select('win32');
  const old=serviceDefinition('win32',f.home,'C:\\Tools\\node.exe','C:\\Retained\\bin\\moremote-service.js',f.data);
  const content=old.content.replace(/windows-launcher-[a-f0-9]{16}/,'windows-launcher-0000000000000000');
  await writeDefinition({...def,content});
  await f.select('win32',true,{content});
  await installService(def);
  assert.equal(await readFile(def.path,'utf16le'),def.content);
 }finally{await f.close()}
});
