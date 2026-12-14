// MoRemote adaptation: bounded read-only local credential selection and independent identity.
// Upstream portions: Copyright (c) 2025-present Mohamed Boudra, Apache-2.0.
// Changed for this companion; retained release license/provenance: licenses/Paseo-0.15.3.txt and NOTICE.
import { readFileSync,statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { createHostClient, parseHostTarget } from '@getpaseo/client/node';
import { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import { createHostChannelTransport } from '@getpaseo/client/internal/hosts';
import { normalizeLoopbackToLocalhost, parseConnectionUri } from '@getpaseo/protocol/daemon-endpoints';
import type { ServerInfoStatusPayload,AgentSnapshotPayload } from '@getpaseo/protocol/messages';
import type { Config,Pair } from './config.js';
import type { Command, OfficialOperations } from './operations.js';
import { canonical,type ReceiptState,type OperationJournal,type Occurrence } from './journal.js';
import { occurrenceBinding } from './bindings.js';
import { LIMITS } from './limits.js';
import {buildNotificationPreview,type NotificationPreview} from './notification-preview.js';
import {LiveDirectory} from './live-directory.js';
import {evidenceForCommand,contentDigest,type Evidence} from './evidence.js';
import {BOT_GRACE_MS,classify,quietCandidate,turnStarterFrom,type AgentReads,type AttentionKind,type TurnStarter,type Verdict} from './attention-quieting.js';
import {errorDeferral,requestDeferral,type DeferredSubject} from './attention-deferral.js';
/** `deferUntil`: a live Bot's grace period (decision 0004); `deferralKey` names what it waits on. */
export interface Attention{preview?:NotificationPreview;agentId:string;requestId?:string;requestBinding?:string;occurrence?:Occurrence;kind:'finished'|'question'|'permission'|'error';timestamp:number;deferUntil?:number;deferralKey?:string}
type TerminalAttention={agentId:string;kind:'finished'|'error';timestamp:number;observedOrder:number};
type TerminalRead={event:TerminalAttention;valid:boolean;next:TerminalAttention|null};
type RequestRead={agentId?:string;observedOrder:number;stale:Set<string>};
function boundedFile(path:string,max:number){if(statSync(path).size>max)throw Error('OFFICIAL_FILE_LIMIT');const raw=readFileSync(path,'utf8');if(Buffer.byteLength(raw)>max)throw Error('OFFICIAL_FILE_LIMIT');return raw}
function normalizeTarget(target:string):string|null{try{const t=target.trim();if(t.startsWith('tcp://')){const p=parseConnectionUri(t);return normalizeLoopbackToLocalhost(p.isIpv6?'['+p.host+']:'+p.port:p.host+':'+p.port)}if(t.startsWith('unix://')||t.startsWith('pipe://'))return t;if(t.startsWith('/'))return 'unix://'+t;if(t.startsWith('\\\\.\\pipe\\'))return 'pipe://'+t;if(/^\d+$/.test(t))return 'localhost:'+t;return normalizeLoopbackToLocalhost(t)}catch{return null}}
export function localListen(home:string){const lock=JSON.parse(boundedFile(join(home,'paseo.pid'),65536));if(typeof lock.listen!=='string'||lock.listen.length>4096)throw Error('INVALID_OFFICIAL_PID');return lock.listen as string}
export function readLocalCredentialForTarget(home:string,target:string){try{const a=normalizeTarget(target),b=normalizeTarget(localListen(home));if(!a||!b||a!==b)return undefined;const token=boundedFile(join(home,'local-credential'),256).trim();return /^[A-Za-z0-9_-]{43}$/.test(token)?token:undefined}catch{return undefined}}
export function projectTask(a:AgentSnapshotPayload){return {agentId:a.id,pendingRequests:a.pendingPermissions.map(request=>({requestId:request.id,request}))}}
export class OfficialClient implements OfficialOperations{
 readonly sdk:DaemonClient;
 private subscription:ReturnType<DaemonClient['observeEvents']>|undefined;
 private liveDirectory:LiveDirectory;
 readonly generation=randomUUID();
 private serverId='';
 private callbacks=new Set<(event:Attention)=>void>();
 private unlisten:(()=>void)|undefined;
 private terminalPublished=new Map<string,string>();
 private terminalReads=new Map<string,TerminalRead>();
 private previewLanes:Promise<void>[]=[Promise.resolve(),Promise.resolve()];
 private previewLane=0;
 private requestReads=new Set<RequestRead>();
 private observationOrder=0;
 private previewAgents=new Map<string,AgentSnapshotPayload>();
 private pendingTasks=new Map<string,ReturnType<typeof projectTask>>();
 private turnStarters=new Map<string,TurnStarter>();
 private requestVerdicts=new Map<string,Promise<Verdict>>();
 private closed=false;
 constructor(readonly config:Config,private journal?:OperationJournal,onDisplayChange?:()=>void){const target=config.target||localListen(config.paseoHome);const password=parseHostTarget(target).password||process.env.PASEO_PASSWORD;
 this.sdk=createHostClient(target,{clientId:config.clientId,clientType:'cli',appVersion:'moremote-cli/0.1.0',...(password?{password}:{localCredential:()=>readLocalCredentialForTarget(config.paseoHome,target)}),reconnect:{enabled:false},connectTimeoutMs:15000,logger:{debug(){},info(){},warn(){},error(){}}});this.liveDirectory=new LiveDirectory(this.sdk,onDisplayChange);}
 async connect(onAuthenticated?:()=>void){await this.sdk.connect();const info=this.info();if(!info||info.features?.explicitEventSubscriptions!==true){await this.sdk.close();throw Error('EXPLICIT_SUBSCRIPTIONS_REQUIRED')}if(this.config.daemonServerId&&info.serverId!==this.config.daemonServerId){await this.sdk.close();throw Error('DAEMON_IDENTITY_CHANGED')}
 onAuthenticated?.();
 this.serverId=info.serverId;this.journal?.retireGeneration(info.serverId,this.generation);
 this.unlisten=this.sdk.subscribeRawMessages(message=>{
 if(message.type==='agent_attention_required'){const p=message.payload;if(p.reason!=='permission'){
 const event:TerminalAttention={agentId:p.agentId,kind:p.reason,timestamp:Date.parse(p.timestamp),observedOrder:++this.observationOrder};
 if(!Number.isSafeInteger(event.timestamp)||event.timestamp<0)return;
 const pending=this.terminalReads.get(p.agentId);
 if(pending){
 const latest=pending.next||pending.event;
 if(event.timestamp<latest.timestamp||event.timestamp===latest.timestamp&&event.kind===latest.kind)return;
 pending.next=event;
 }else this.readTerminal(event);
 }else{
 // Recover pending question/permission prompts immediately when agent_attention_required
 // arrives without a preceding agent_permission_request.
 this.fenceRequestReads(p.agentId,++this.observationOrder);
 void this.readCurrent(p.agentId,agent=>{for(const r of agent?.pendingPermissions||[])this.emitRequest(p.agentId,r)}).catch(()=>{});
 }}
 if(message.type==='agent_permission_request'){const p=message.payload;this.fenceRequestReads(p.agentId,++this.observationOrder);void this.readCurrent(p.agentId,agent=>{const r=agent?.pendingPermissions?.find(r=>r.id===p.request.id);if(r)this.emitRequest(p.agentId,r)}).catch(()=>{})}
 if(message.type==='agent_permission_resolved'){const p=message.payload;this.fenceRequestReads(p.agentId,++this.observationOrder);this.journal?.resolution(this.serverId,p.agentId,p.requestId,this.generation,p.resolution);this.requestVerdicts.delete(p.agentId+'\n'+p.requestId);const task=this.pendingTasks.get(p.agentId);if(task){task.pendingRequests=task.pendingRequests.filter(r=>r.requestId!==p.requestId);if(!task.pendingRequests.length)this.pendingTasks.delete(p.agentId)}}
 });
 // The SDK keeps an unacknowledged subscription pending across disconnects.
 // This adapter reconnects with a fresh client, so the old wait must end.
 const connection = new AbortController();
 const unsubscribe = this.sdk.subscribeConnectionStatus(({status}) => {
  if (status !== 'connected') connection.abort();
 });
 try {
  this.subscription = this.sdk.observeEvents([
   'agent_attention_required','agent_permission_request','agent_permission_resolved','status.server_info',
  ], {notifications:false, signal:connection.signal});
  await this.subscription.ready;
 } finally {
  unsubscribe();
 }
 }
 setLiveActivityEnabled(enabled:boolean,enrich:boolean=enabled){this.liveDirectory.setEnabled(enabled,enrich)}
 liveActivitySnapshot(){const agents=this.liveDirectory.snapshot();return agents?{daemonServerId:this.serverId,hostName:this.info()?.hostname||hostname(),agents,workspaces:this.liveDirectory.workspaces(),requestWorkspace:(id:string)=>this.liveDirectory.requestWorkspace(id)}:null}
 info():ServerInfoStatusPayload|null{return this.sdk.getLastServerInfoMessage()}
 private emit(event:Attention){if(Number.isSafeInteger(event.timestamp)&&event.timestamp>=0)for(const cb of this.callbacks)cb(event)}
 /** Exact agent reads, here and through links; also used to re-check a deferral when it falls due. */
 agentReads():AgentReads{return {
  // The daemon also resolves titles and prefixes; only the exact agent is evidence.
  agent:async agentId=>{const found=(await this.sdk.fetchAgent({agentId,timeout:15000}))?.agent;return found?.id===agentId?found:null},
  linkedAgent:(serverId,agentId)=>this.readLinkedAgent(serverId,agentId),
 }}
 // Decision 0004: hidden children do not alert, a live Bot gets a grace period. Unlabelled agents never pay a read.
 private verdict(agent:AgentSnapshotPayload,kind:AttentionKind,accept:(current:AgentSnapshotPayload)=>boolean){
  return classify(agent,kind,{...this.agentReads(),turnStarter:target=>this.readTurnStarter(target,accept)});
 }
 /** A deferred alert falls due when the grace period that began at its subject's first deferral ends. */
 private apply(event:Attention,verdict:Verdict,deferral:{key:string;subject:DeferredSubject}):Attention|null{
  if(verdict.action==='drop')return null;
  if(verdict.action==='deliver')return event;
  const firstSeen=this.journal?.defer(deferral.key,deferral.subject,verdict.bot,Date.now())??Date.now();
  return {...event,deferUntil:firstSeen+BOT_GRACE_MS,deferralKey:deferral.key};
 }
 /** One agent on a linked host, through this daemon's route to it; the route closes after the read. */
 private async readLinkedAgent(serverId:string,agentId:string){
  this.sdk.requireConnectedHosts();
  const scopeId=randomUUID();
  let timer:NodeJS.Timeout|undefined;
  const routeId=await Promise.race([
   this.sdk.openHostRoute(serverId,scopeId),
   new Promise<never>((_,reject)=>{timer=setTimeout(()=>{this.sdk.cancelHostRoute(scopeId);reject(Error('LINKED_HOST_TIMEOUT'))},5000)}),
  ]).finally(()=>clearTimeout(timer));
  const routed=new DaemonClient({url:'ws://routed-host/ws',clientId:scopeId,transportFactory:createHostChannelTransport(this.sdk,serverId,scopeId,routeId),
   reconnect:{enabled:false},connectTimeoutMs:5000,logger:{debug(){},info(){},warn(){},error(){}}});
  try{
   await routed.connect();
   const found=(await routed.fetchAgent({agentId,timeout:5000}))?.agent;
   return found?.id===agentId?found:null;
  }finally{await routed.close().catch(()=>{})}
 }
 /** One bounded canonical tail in a preview slot; a whole turn when the daemon pages by turn. */
 private async readTurnStarter(agent:AgentSnapshotPayload,accept:(current:AgentSnapshotPayload)=>boolean){
  const turnId=agent.activeTurn?.turnId;
  const cached=turnId?this.turnStarters.get(agent.id+'\n'+turnId):undefined;
  if(cached)return cached;
  const wholeTurn=(this.info()?.features as Record<string,unknown>|undefined)?.wholeTurnTimeline===true;
  const timeline=await this.withPreviewSlot(()=>this.sdk.fetchAgentTimeline(agent.id,{direction:'tail',projection:'canonical',timeout:5000,
   ...(wholeTurn?{wholeTurns:true,limit:1}:{limit:100})}));
  // The page must describe the same turn the alert came from.
  if(timeline.agentId!==agent.id||!timeline.agent||!accept(timeline.agent)||timeline.staleCursor||timeline.gap)return null;
  const starter=turnStarterFrom(timeline.entries,{turnId,wholeTurn,hasOlder:timeline.hasOlder===true});
  // Only the owner's claim is final: they can still steer a turn an agent started.
  if(starter?.by==='user')this.remember(this.turnStarters,agent.id+'\n'+starter.turnId,starter);
  return starter;
 }
 private remember<V>(map:Map<string,V>,key:string,value:V){
  if(map.size>=LIMITS.attention&&!map.has(key))map.delete(map.keys().next().value!);
  map.set(key,value);
 }
 private emitRequest(agentId:string,request:AgentSnapshotPayload['pendingPermissions'][number]){
  const occurrence=this.journal?.currentOccurrence(this.serverId,agentId,request.id);
  if(this.journal&&!occurrence)return;
  // Pending requests have independent lifetimes. The global attention clock can
  // still describe an older finished turn; never use it to expire a new request.
  // Runtime journals retain one observation clock per exact current occurrence.
  const agent=this.previewAgents.get(agentId);
  const kind=request.kind==='question'?'question':'permission';
  const event:Attention={agentId,requestId:request.id,occurrence,kind,timestamp:occurrence?.createdAt??Date.now(),...(agent?{preview:buildNotificationPreview(agent,this.info()?.hostname||hostname(),kind,request)}:{})};
  const decision=agent&&quietCandidate(agent)?this.requestDecision(agent,request):null;
  if(!decision){this.emit(event);return}
  void decision.then(verdict=>{
   if(this.closed||occurrence&&!this.journal?.isCurrent(occurrence))return;
   const held=this.apply(event,verdict,requestDeferral(this.serverId,agentId,request,occurrence?.fingerprint));
   if(held)this.emit(held);
  }).catch(()=>{});
 }
 /** A request is decided once, against the turn it was first observed in; later turns never reclassify it. */
 private requestDecision(agent:AgentSnapshotPayload,request:AgentSnapshotPayload['pendingPermissions'][number]){
  const occurrence=this.journal?.currentOccurrence(this.serverId,agent.id,request.id);
  if(this.journal&&!occurrence)return null;
  const key=occurrence?.occurrenceId??agent.id+'\n'+request.id;
  let decision=this.requestVerdicts.get(key);
  if(!decision){
   // Without a turn identity nothing binds the request to the turn read.
   const turn=agent.activeTurn?.turnId;
   decision=this.verdict(agent,request.kind==='question'?'question':'permission',current=>!!turn&&current.activeTurn?.turnId===turn);
   this.remember(this.requestVerdicts,key,decision);
  }
  return decision;
 }
 private async withPreviewSlot<T>(body:()=>Promise<T>):Promise<T>{
 const lane=this.previewLane++%this.previewLanes.length;
 const pending=this.previewLanes[lane].then(body);
 this.previewLanes[lane]=pending.then(()=>{},()=>{});return pending;
 }
 private readTerminal(event:TerminalAttention,initialAgent?:AgentSnapshotPayload){
 const recoverLiveTurn=this.liveDirectory.captureTerminalRecovery(event.agentId);
 const read:TerminalRead={event,valid:true,next:null};this.terminalReads.set(event.agentId,read);
 const complete=async(agent:AgentSnapshotPayload|null)=>{
 if(this.terminalReads.get(event.agentId)!==read)return;
 let entries:Awaited<ReturnType<DaemonClient['fetchAgentTimeline']>>['entries']=[];
 const canonical=agent?this.terminalTimestamp(agent,event):null;
 const published=canonical!==null&&this.terminalPublished.get(event.agentId)===event.kind+':'+canonical;
 if(!published&&read.valid&&!read.next&&agent&&canonical!==null&&event.kind==='finished'){
  try{
   const timeline=await this.withPreviewSlot(async()=>{
    if(!read.valid||read.next||this.terminalReads.get(event.agentId)!==read||event.timestamp+LIMITS.snapshotMs<=Date.now())return null;
    return this.sdk.fetchAgentTimeline(event.agentId,{direction:'tail',projection:'canonical',limit:30,timeout:5000});
   });
   if(!timeline||timeline.agentId!==event.agentId||this.terminalTimestamp(timeline.agent,event)!==canonical)read.valid=false;
   else if(!timeline.staleCursor&&!timeline.gap)entries=timeline.entries;
  }catch{ /* Title/host remain useful when an optional read fails; never delay beyond five seconds. */ }
 }
 // Decided while the read is fenced: a newer event or snapshot still retires it.
 let verdict:Verdict={action:'deliver'};
 if(!published&&read.valid&&!read.next&&agent&&canonical!==null&&quietCandidate(agent)&&this.terminalReads.get(event.agentId)===read){
  verdict=await this.verdict(agent,event.kind,current=>{const same=this.terminalTimestamp(current,event)===canonical;if(!same)read.valid=false;return same});
 }
 if(this.terminalReads.get(event.agentId)!==read)return;
 this.terminalReads.delete(event.agentId);
 if(read.next){this.readTerminal(read.next);return}
 if(!read.valid||published)return;
 const timestamp=this.terminalTimestamp(agent,event);if(timestamp!==null&&agent){
  if(this.terminalPublished.size>=LIMITS.attention&&!this.terminalPublished.has(event.agentId))this.terminalPublished.delete(this.terminalPublished.keys().next().value!);
  this.terminalPublished.set(event.agentId,event.kind+':'+timestamp);
  recoverLiveTurn?.(agent,event.kind,timestamp);
  // Published even when dropped, so recovery never retries it.
  const held=this.apply({agentId:event.agentId,kind:event.kind,timestamp,preview:buildNotificationPreview(agent,this.info()?.hostname||hostname(),event.kind,undefined,entries)},
   verdict,errorDeferral(this.serverId,event.agentId,timestamp));
  if(held)this.emit(held);
 }
 };
 // One bounded optional canonical tail, never an additional live subscription or write.
 if(initialAgent)void complete(initialAgent);
 else void this.sdk.fetchAgent({agentId:event.agentId,timeout:15000}).then(value=>complete(value?.agent||null)).catch(()=>complete(null));
 }
 private terminalTimestamp(agent:AgentSnapshotPayload|null,event:TerminalAttention){
 if(!agent||agent.id!==event.agentId||!agent.requiresAttention||agent.attentionReason!==event.kind||agent.activeTurn)return null;
 if(event.kind==='finished'?agent.status!=='idle'&&agent.status!=='closed':agent.status!=='error')return null;
 const timestamp=Date.parse(agent.attentionTimestamp||'');
 // Paseo sets attention before broadcasting; the raw clock is delivery time,
 // not identity. A later attention or user turn cannot belong to this event.
 if(!Number.isSafeInteger(timestamp)||timestamp<0||timestamp>event.timestamp||agent.lastUserMessageAt&&Date.parse(agent.lastUserMessageAt)>event.timestamp)return null;
 return timestamp;
 }
 private fenceTerminalRead(agentId:string,agent:AgentSnapshotPayload|null,observationOrder:number){
 const pending=this.terminalReads.get(agentId);if(!pending)return;
 // A request begun before an event cannot retire that newer event, even if
 // its older server snapshot arrives later. Keep the slot until it settles.
 if(observationOrder>=pending.event.observedOrder&&this.terminalTimestamp(agent,pending.event)===null)pending.valid=false;
 if(pending.next&&observationOrder>=pending.next.observedOrder&&this.terminalTimestamp(agent,pending.next)===null)pending.next=null;
 }
 onAttention(callback:(event:Attention)=>void){this.callbacks.add(callback);return ()=>{this.callbacks.delete(callback)}}
 requestContext(){return {serverId:this.serverId,generation:this.generation,journal:this.journal}}
 private beginRequestRead(agentId?:string):RequestRead{const read={agentId,observedOrder:++this.observationOrder,stale:new Set<string>()};this.requestReads.add(read);return read}
 private fenceRequestReads(agentId:string,observedOrder:number){
  // Track only in-flight reads, not an unbounded history of observed agents.
  for(const read of this.requestReads)if(read.observedOrder<observedOrder&&(read.agentId===undefined||read.agentId===agentId))read.stale.add(agentId);
 }
 private acceptRequestRead(read:RequestRead,agentId:string){
  if(!this.requestReads.has(read)||read.stale.has(agentId))return false;
  this.fenceRequestReads(agentId,read.observedOrder);return true;
 }
 private async readCurrent(agentId:string,observe?:(agent:AgentSnapshotPayload|null)=>void){
  const read=this.beginRequestRead(agentId);
  try{
   const value=await this.sdk.fetchAgent({agentId,timeout:15000});
   if(!this.acceptRequestRead(read,agentId))return null;
   const agent=value?.agent||null;this.fenceTerminalRead(agentId,agent,read.observedOrder);this.journal?.syncRequests(this.serverId,agentId,this.generation,agent?.pendingPermissions||[]);
   this.rememberRequests(agentId,agent);
   // Observation, journal synchronization and notification share one fence.
   observe?.(agent);return agent;
  }finally{this.requestReads.delete(read)}
 }
 async current(agentId:string){return this.readCurrent(agentId)}
 private rememberRequests(agentId:string,agent:AgentSnapshotPayload|null){
  if(agent&&quietCandidate(agent))for(const request of agent.pendingPermissions)void this.requestDecision(agent,request);
  if(agent?.pendingPermissions.length)this.previewAgents.set(agentId,agent);else this.previewAgents.delete(agentId);
  if(agent?.pendingPermissions.length)this.pendingTasks.set(agentId,projectTask(agent));else this.pendingTasks.delete(agentId);
 }
 // Only accepted source reads enter this cache. A limited discovery page cannot
 // erase a still-current request previously observed through its exact event.
 notificationSnapshot(){return {version:1,daemonServerId:this.serverId,tasks:structuredClone([...this.pendingTasks.values()])}}
 async send(command:Extract<Command,{type:'send'}>){if(!this.sdk.isConnected)throw Error('OFFICIAL_DISCONNECTED');await this.sdk.sendAgentMessage(command.agentId,command.text,{messageId:command.messageId})}
 async permission(command:Extract<Command,{type:'permission'}>){if(!this.sdk.isConnected)throw Error('OFFICIAL_DISCONNECTED');const result=await this.sdk.respondToPermissionAndWait(command.agentId,command.requestId,command.response,15000);if(!isDeepStrictEqual(result.resolution,command.response))throw Error('RESOLUTION_MISMATCH')}
 async reconcile(command:Command,pair?:Pick<Pair,'pairId'|'rootKey'>):Promise<ReceiptState|null>{return this.reconcileEvidence(evidenceForCommand(command,this.serverId),pair)}
 async reconcileEvidence(evidence:Evidence,pair?:Pick<Pair,'pairId'|'rootKey'>):Promise<ReceiptState|null>{if(evidence.serverId!==this.serverId)return null;if(evidence.type==='permission'){if(!pair||!this.journal)return null;for(const fact of this.journal.resolutionFacts(this.serverId,evidence.agentId,evidence.requestId))if(await occurrenceBinding(pair,fact)===evidence.requestBinding&&fact.response===evidence.responseDigest)return 'resolved';return null}if(!this.sdk.isConnected)return null;
 const timeline=await this.sdk.fetchAgentTimeline(evidence.agentId,{direction:'tail',projection:'canonical',limit:100,timeout:15000});if(timeline.agentId!==evidence.agentId)return null;
 return timeline.entries.some(e=>e.item.type==='user_message'&&e.item.clientMessageId===evidence.messageId&&contentDigest(e.item.text)===evidence.textDigest)?'accepted':null;}
 async snapshot(){const info=this.info();if(!info)throw Error('OFFICIAL_IDENTITY_UNAVAILABLE');const read=this.beginRequestRead();try{const result=await this.sdk.fetchAgents({page:{limit:LIMITS.tasks},filter:{includeArchived:false,includeInternal:false},sort:[{key:'updated_at',direction:'desc'}],timeout:15000});
 const agents=result.entries.slice(0,LIMITS.tasks).map(entry=>entry.agent).filter(agent=>this.acceptRequestRead(read,agent.id));
 for(const a of agents){this.fenceTerminalRead(a.id,a,read.observedOrder);this.journal?.syncRequests(this.serverId,a.id,this.generation,a.pendingPermissions);this.rememberRequests(a.id,a);this.journal?.syncAttention(a.id,a.requiresAttention===true,a.attentionTimestamp?Date.parse(a.attentionTimestamp):null)}
 for(const a of agents){
  for(const request of a.pendingPermissions)this.emitRequest(a.id,request);
  if(a.attentionReason&&a.attentionReason!=='permission'&&a.attentionTimestamp&&!this.terminalReads.has(a.id)){
   const event:TerminalAttention={agentId:a.id,kind:a.attentionReason,timestamp:Date.parse(a.attentionTimestamp),observedOrder:read.observedOrder};
   // Recovery uses the same fenced preview read as live events, without blocking
   // directory/control polling or reading expired history. At most two tails run.
   if(this.terminalTimestamp(a,event)!==null&&event.timestamp+LIMITS.snapshotMs>Date.now()&&this.terminalPublished.get(a.id)!==event.kind+':'+event.timestamp)this.readTerminal(event,a);
  }
 }
 return {...this.notificationSnapshot(),hostName:(info.hostname||hostname()).slice(0,256),measuredAt:Date.now()};}finally{this.requestReads.delete(read)}}
 async close(){this.closed=true;this.liveDirectory.stop();this.callbacks.clear();this.terminalPublished.clear();this.previewAgents.clear();this.pendingTasks.clear();this.turnStarters.clear();this.requestVerdicts.clear();this.terminalReads.clear();this.requestReads.clear();this.unlisten?.();await this.subscription?.release().catch(()=>{});await this.sdk.close()}
}
