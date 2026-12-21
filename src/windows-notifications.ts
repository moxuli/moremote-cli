import {randomUUID} from 'node:crypto';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {assertSeparateHome,loadConfig,type Config} from './config.js';
import {requestControl} from './control.js';
import {OfficialClient} from './official-client.js';
import {windowsOwner} from './paseo-connection.js';
import {installEnrollment} from './install-enrollment.js';
import {assertServiceRewritable,command,currentDefinition,managedEntry,promoteWindowsTask,
 stopService,updatePackage,windowsTaskLevel} from './service.js';
import {stopManagedRuntime} from './supervisor.js';
import {readUpdateState} from './update-state.js';
import {packageManaged,packageVersion} from './updater.js';
import {withGuardedUpgrade,normalTaskRepair,eligibleUpgrade,currentAttempt,finishPermission,notificationStatus,permissionFlow,readPermission,type Mode} from './windows-permission.js';
import {isWindowsAdministrator,inspectProcess,requestUac,type Approval} from './windows-uac.js';

async function taskDefinition(dir:string) {
 const state=readUpdateState(dir);
 const entry=state?join(dirname(await managedEntry(dir,state.bootstrap)),'moremote-service.js'):
  fileURLToPath(new URL('../bin/moremote-cli.js',import.meta.url));
 return currentDefinition(entry,dir);
}

export async function controlStatus(dir:string,platform=process.platform,query=requestControl) {
 let runtime;
 try{runtime=await query(dir,'status')}
 catch(error){
  if(platform!=='win32')throw error;
  return {runtime:null,runtimeUnavailable:true,...windowsStatus(dir,null,platform)};
 }
 return {runtime,...windowsStatus(dir,runtime,platform)};
}

export function windowsStatus(dir:string,rt?:Record<string,unknown>|null,platform=process.platform) {
 if(platform!=='win32')return {};
 try{return {notificationPermission:notificationStatus(readPermission(dir),rt)}}
 catch{return {notificationPermission:{state:'unknown'}}}
}

async function probe(config:Config) {
 const owner=windowsOwner(config);
 if(!owner)return;
 const levels=await inspectProcess(owner.pid);
 if(owner.fingerprint!==windowsOwner(config)?.fingerprint)return;
 return {...levels,...owner};
}

export async function allowPaseoStartup(platform:string=process.platform,check=isWindowsAdministrator) {
 if(platform!=='win32')return true;
 try{return !await check()}catch{return false}
}

async function preflight(config:Config) {
 const client=new OfficialClient({...config,clientId:'moremote-cli-'+randomUUID()});
 try{await client.connect()}finally{await client.close()}
}

export async function requestWindowsPermission(dir:string,mode:Mode) {
 if(process.platform!=='win32')return notificationStatus('ordinary');
 const config=await loadConfig(dir);
 const info=await probe(config).catch(()=>undefined);
 if(info?.worker!=='elevated'){
  // No unverified fallback may tear down a working installation.
  if(mode==='setup'){
   await preflight(config);
   if(info){
    const task=await windowsTaskLevel(await taskDefinition(dir));
    const live=task==='highest'?await requestControl(dir,'status').catch(()=>null):null;
    const repair=normalTaskRepair(info.caller,task,!!(live?.eventSubscriptionReady&&config.cloudEnabled&&config.localEnrollment));
    if(repair==='manual-repair')return {state:repair,code:'COMPANION_TASK_REPAIR_REQUIRED',
     hint:'The existing login task runs as administrator. Run setup from an administrator terminal to restore limited privileges.'};
    if(repair==='restore-limited'){
     await installEnrollment(dir,undefined,true);
     return {state:'restored-limited'};
    }
    if(repair==='ready')return notificationStatus('ready');
   }
  }
  return notificationStatus(info?'ordinary':'unknown');
 }
 const def=await taskDefinition(dir);
 const task=await windowsTaskLevel(def);
 if(task==='highest'){
  const runtime=await requestControl(dir,'status').catch(()=>null);
  if(runtime?.eventSubscriptionReady===true&&config.cloudEnabled&&config.localEnrollment)
   return notificationStatus('granted',runtime);
  if(mode==='upgrade')return notificationStatus('granted');
 }
 return permissionFlow(dir,mode,{
  inspect:async()=>({...info,task}),
  prepare:async()=>{
   await assertServiceRewritable(def,true);
   // Do not install packages from the elevated helper.
   if(await packageManaged()||readUpdateState(dir))await updatePackage(dir,await packageVersion());
  },
  request:async(mode,attempt)=>{
   const input={dir,mode,attempt,sid:info.sid,fingerprint:info.fingerprint};
   // Windows decides whether the current interactive account needs a consent dialog.
   return requestUac(input);
  }
 });
}

// Only the first launch of an actual managed candidate can ask. This also
// covers updates driven by an older retained supervisor. Never prompt from
// a login, an ordinary foreground run, a rollback, or a reconnect loop.
export async function afterWindowsUpgrade(dir:string,version:string,signal:AbortSignal) {
 if(process.platform!=='win32'||process.env.MOREMOTE_MANAGED_CHILD!=='1'
  ||process.env.MOREMOTE_BACKGROUND_SERVICE!=='1'||readUpdateState(dir)?.activating!==version)return;
 for(let i=0;i<60&&!signal.aborted;i++){
  await sleep(1000,undefined,{signal});
  const state=readUpdateState(dir);
  if(state?.activating===version)continue;
  if(!state?.enabled||state.active!==version||state.failed===version||signal.aborted)return;
  const config=await loadConfig(dir);
  if(eligibleUpgrade(state,version,config))await requestWindowsPermission(dir,'upgrade');
  return;
 }
}

async function revalidate(input:Approval) {
 const {dir,sid,attempt,fingerprint}=input;
 const config=await loadConfig(dir);
 assertSeparateHome(dir,config.paseoHome);
 const info=await probe(config);
 if(!info||info.worker!=='elevated'||info.caller!=='elevated'||info.sid!==sid||
   info.fingerprint!==fingerprint||!currentAttempt(dir,attempt))throw Error('INVALID_ELEVATION_CONTEXT');
 return {config,info};
}

// Run in the same account only. Reconfirm identity against the owner pipe
// before stopping anything. An upgrade cannot enable enrollment or cloud.
export async function completeApproval(input:Approval) {
 const {dir,mode,attempt}=input;
 if(process.platform!=='win32'||typeof dir!=='string'||resolve(dir)!==dir||
    !['setup','upgrade'].includes(mode))throw Error('INVALID_PERMISSION_REQUEST');
 const {config,info}=await revalidate(input);
 try{
  await applyApproval(input,config,info.serverId);
  await finishPermission(dir,attempt,'granted');
 }catch(error){
  await finishPermission(dir,attempt,'failed');
  throw error;
 }
}

async function applyApproval(input:Approval,config:Config,serverId:string) {
 const {dir,mode}=input;
 const official=new OfficialClient({...config,daemonServerId:serverId,clientId:'moremote-cli-'+randomUUID()});
 try{await official.connect()}finally{await official.close()}
 const def=await taskDefinition(dir);
 const level=await windowsTaskLevel(def);
 if(mode==='setup'){
  if(level==='modified')throw Error('SERVICE_DEFINITION_MODIFIED');
  await revalidate(input);
  await installEnrollment(dir,async()=>{await revalidate(input)});
 }else{
  if(level!=='limited')throw Error('UPGRADE_CHANGED');
  await withGuardedUpgrade(dir,await packageVersion(),async entry=>{
   await revalidate(input);
   const next=currentDefinition(entry,dir);
   await promoteWindowsTask(def,next);
   await stopService(next);
   await stopManagedRuntime(dir);
   if(await windowsTaskLevel(next)!=='highest')throw Error('TASK_ELEVATION_FAILED');
  });
  await command('schtasks',['/Run','/TN','\\MoRemoteCLI']);
 }
 if(await windowsTaskLevel(await taskDefinition(dir))!=='highest')throw Error('TASK_ELEVATION_FAILED');
}
