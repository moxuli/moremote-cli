import {randomUUID} from 'node:crypto';
import {renameSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {loadConfig,privateDirectory,privateManagedDirectory} from './config.js';
import {createPrivateFile,hasCode,inspectResource,readPrivateText,removeOwnedResource} from './resources.js';
import {managedEntry} from './service.js';
import {compatibleEntry} from './updater.js';
import {managedRoot,updateLock,readUpdateState,writeUpdateState} from './update-state.js';

export type Mode='setup'|'upgrade';
export type Probe={
  worker:'normal'|'elevated'|'unknown';
  caller:'limited'|'elevated';
  task:'highest'|'limited'|'absent'|'modified';
};
type Decision='granted'|'declined'|'pending'|'failed';
type State=Decision|'ordinary'|'unknown'|'ready'|'required';
export interface PermissionDeps {
  inspect:()=>Promise<Probe>;
  prepare:()=>Promise<void>;
  request:(mode:Mode,attempt:string)=>Promise<'approved'|'declined'|'failed'|'started'>;
}

const file='windows-notification-permission.json';
const owner='MoRemote Windows notification permission v1';
type Receipt={owner:string;state:Decision;attempt:string;at:number};
const windowMs=5*60_000;
function receipt(dir:string):Receipt|undefined {
  let root:string;
  try {root=managedRoot(dir)} catch(error){if(hasCode(error,'ENOENT'))return;throw error}
  const path=join(root,file);
  if(!inspectResource(path,'file',true))return;
  const value=JSON.parse(readPrivateText(path,1024).text);
  if(value?.owner!==owner||!['granted','declined','pending','failed'].includes(value.state)
    ||typeof value.attempt!=='string'||!Number.isSafeInteger(value.at))throw Error('INVALID_PERMISSION_RECEIPT');
  return value;
}
export function readPermission(dir:string):Decision|undefined {
  const current=receipt(dir);
  if(current?.state==='pending'&&Date.now()-current.at>=windowMs)return 'failed';
  return current?.state;
}
function writeReceipt(dir:string,attempt:string,state:Decision) {
  const path=join(managedRoot(dir),file),temp=path+'.'+randomUUID()+'.tmp';
  const identity=createPrivateFile(temp,JSON.stringify({owner,state,attempt,at:Date.now()}));
  try {renameSync(temp,path)}finally{removeOwnedResource(temp,identity)}
}
export function currentAttempt(dir:string,attempt:string) {
  const pending=receipt(dir);
  return pending?.state==='pending'&&pending.attempt===attempt&&Date.now()-pending.at<windowMs;
}
export async function finishPermission(dir:string,attempt:string,decision:Decision){
  return updateLock(dir,async()=>{
    if(currentAttempt(dir,attempt))writeReceipt(dir,attempt,decision);
    return readPermission(dir)??'failed';
  },'notification-permission');
}

export function notificationStatus(decision:State|undefined,runtime?:Record<string,unknown>|null) {
  const connected=runtime?.eventSubscriptionReady===true && runtime.paseoTransport==='owner-ipc';
  const state=connected?'ready':runtime?.stage==='access-denied'&&(!decision||decision==='granted')?'required':decision??'unknown';
  if(state==='ready'||state==='ordinary'||state==='unknown'||state==='granted')return {state};
  if(!decision)return {state,code:'PASEO_OWNER_IPC_ACCESS_DENIED',
    hint:'Check local IPC permissions. If Paseo runs as administrator, notifications need matching permission.'};
  return {state,code:'PASEO_NOTIFICATION_PERMISSION_REQUIRED',
    hint:'Paseo runs as administrator. Notifications need permission. Approve the Windows prompt or run moremote-cli setup --yes again.'};
}

// Record the attempt before showing UAC. No lock spans the prompt, the
// privileged child, supervisor drain or another request for status.
export async function permissionFlow(dir:string,mode:Mode,deps:PermissionDeps) {
  const probe=await deps.inspect();
  if(probe.worker!=='elevated')return notificationStatus(probe.worker==='normal'?'ordinary':'unknown');
  if(probe.task==='modified')return notificationStatus('failed');
  if(mode==='upgrade'&&probe.task!=='limited')return notificationStatus(probe.task==='highest'?'granted':'unknown');
  await privateDirectory(dir);
  await privateManagedDirectory(join(dir,'managed'));
  const attempt=randomUUID();
  try{
    const earlier=await updateLock(dir,async()=>{
      const old=readPermission(dir);
      if(old==='pending'||(mode==='upgrade'&&old&&old!=='granted'))return old;
      writeReceipt(dir,attempt,'pending');
    },'notification-permission');
    if(earlier)return notificationStatus(earlier);
  }catch(error){
    if(error instanceof Error&&error.message==='UPDATE_BUSY')return notificationStatus('pending');
    throw error;
  }
  let outcome:Decision='failed';
  try{
    if(mode==='setup')await deps.prepare();
    const result=await deps.request(mode,attempt);
    if(result==='started'&&mode==='upgrade')return notificationStatus(readPermission(dir));
    outcome=result==='approved'?'granted':result==='declined'?'declined':'failed';
  }catch{ /* Keep diagnostics bounded even for native or SDK failures. */ }
  return notificationStatus(await finishPermission(dir,attempt,outcome));
}

type Selection={enabled:boolean;active:string;activating?:string;previous?:string;failed?:string;pending?:string};
export function eligibleUpgrade(state:Selection|undefined,version:string,config:{cloudEnabled:boolean;target?:string}) {
 return !!state&&state.enabled&&state.active===version&&!!state.previous&&state.previous!==version&&
  !state.activating&&!state.pending&&state.failed!==version&&config.cloudEnabled&&!config.target;
}

// A normal worker never needs a new grant. Do not stop a working elevated
// task just because setup was repeated from a limited terminal.
export function normalTaskRepair(caller:Probe['caller'],task:Probe['task'],ready:boolean) {
 if(task!=='highest')return 'ordinary';
 if(ready)return 'ready';
 return caller==='elevated'?'restore-limited':'manual-repair';
}

// UAC can stay open while a retained supervisor stages a different candidate.
// The task must start the guarded supervisor before the writer is released.
export async function withGuardedUpgrade(dir:string,version:string,promote:(entry:string)=>Promise<void>){
 return updateLock(dir,async()=>{
  const state=readUpdateState(dir);
  if(!state||!eligibleUpgrade(state,version,await loadConfig(dir)))throw Error('UPGRADE_CHANGED');
  const entry=await managedEntry(dir,version);
  if(!await compatibleEntry(entry,true))throw Error('WINDOWS_STARTUP_GUARD_REQUIRED');
  const supervisor=join(dirname(entry),'moremote-service.js');
  inspectResource(supervisor,'file',false,false);
  await promote(supervisor);
  state.bootstrap=version;
  writeUpdateState(dir,state);
 });
}
