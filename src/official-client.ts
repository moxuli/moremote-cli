// MoRemote adaptation: bounded read-only local credential selection and independent identity.
// Upstream portions: Copyright (c) 2025-present Mohamed Boudra, Apache-2.0.
// Changed for this companion; retained release license/provenance: licenses/Paseo-0.22.2.txt and NOTICE.
import {openPaseo,paseoConnection,PASEO_CLIENT_CAPABILITIES} from './paseo-connection.js';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import { createHostChannelTransport } from '@getpaseo/client/internal/hosts';
import type { ServerInfoStatusPayload,AgentSnapshotPayload } from '@getpaseo/protocol/messages';
import type { Config,Pair } from './config.js';
import type { Command, OfficialOperations } from './operations.js';
import { canonical,type ReceiptState,type OperationJournal,type Occurrence } from './journal.js';
import { occurrenceBinding } from './bindings.js';
import { LIMITS } from './limits.js';
import {buildNotificationPreview,type NotificationPreview} from './notification-preview.js';
import {LiveDirectory} from './live-directory.js';
import {evidenceForCommand,contentDigest,type Evidence} from './evidence.js';
import {clock,finishedTurn,isUnreadFinish,ownerRead,FINISH_SETTLE_MS,type Finish} from './finish-policy.js';
import {FinishedTurns} from './finished-turns.js';
import {BOT_GRACE_MS,classify,followsFinishPolicy,quietCandidate,turnStarterFrom,type AgentReads,type AttentionKind,type TurnStarter,type Verdict} from './attention-quieting.js';
import {errorDeferral,requestDeferral,type DeferredSubject} from './attention-deferral.js';

/** A linked host's agent read through this daemon's route: same capabilities as the primary
 * connection, so a projectless agent on a 0.22 host is not mistaken for a missing one. */
export function routedClientConfig(scopeId:string,transportFactory:ConstructorParameters<typeof DaemonClient>[0]['transportFactory']){
 return {url:'ws://routed-host/ws',clientId:scopeId,transportFactory,capabilities:PASEO_CLIENT_CAPABILITIES,
  reconnect:{enabled:false},connectTimeoutMs:5000,logger:{debug(){},info(){},warn(){},error(){}}};
}
/** `turnId`: the finished turn, which identifies its alert (decision 0006).
 * `deferUntil`: a live Bot's grace period (decision 0004); `deferralKey` names what it waits on. */
export interface Attention{preview?:NotificationPreview;agentId:string;requestId?:string;requestBinding?:string;occurrence?:Occurrence;kind:'finished'|'question'|'permission'|'error';timestamp:number;turnId?:string;deferUntil?:number;deferralKey?:string}
type TimelineEntry=Awaited<ReturnType<DaemonClient['fetchAgentTimeline']>>['entries'][number];
/** The exact read after the daemon's own event: one per conversation, with one latest follow-up. */
type TerminalRead={timestamp:number;kind:string;next?:{timestamp:number;kind:string}};
type RequestRead={agentId?:string;observedOrder:number;stale:Set<string>};
const isUnreadError=(agent:AgentSnapshotPayload)=>agent.status==='error'&&!agent.activeTurn&&agent.requiresAttention===true&&agent.attentionReason==='error';
export function projectTask(a:AgentSnapshotPayload){return {agentId:a.id,pendingRequests:a.pendingPermissions.map(request=>({requestId:request.id,request}))}}
export class OfficialClient implements OfficialOperations{
 readonly sdk:DaemonClient;
 private readonly connectSession:()=>Promise<void>;
 private subscription:ReturnType<DaemonClient['observeEvents']>|undefined;
 private liveDirectory:LiveDirectory;
 readonly generation=randomUUID();
 private serverId='';
 private callbacks=new Set<(event:Attention)=>void>();
 private unlisten:(()=>void)|undefined;
 private finishedTurns:FinishedTurns<TimelineEntry>;
 private errorsSeen=new Map<string,number>();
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
 readonly transport:ReturnType<typeof paseoConnection>['transport'];
 constructor(readonly config:Config,private journal?:OperationJournal,onDisplayChange?:()=>void,finishSettleMs=FINISH_SETTLE_MS){
 const connection=paseoConnection(config);
 this.transport=connection.transport;
 const session=openPaseo(connection,config.clientId,15000);
 this.sdk=session.sdk;
 this.connectSession=session.connect;
 this.liveDirectory=new LiveDirectory(this.sdk,onDisplayChange,(agentId,agent,previous)=>{
  if(!agent){this.finishedTurns.forget(agentId);return}
  const finish=finishedTurn(previous,agent);
  this.observe(agent,previous);
  if(finish)this.finishedTurns.ended(agent,finish);
 });
 const reads=this.agentReads();
 this.finishedTurns=new FinishedTurns<TimelineEntry>({
  read:(agentId,turns)=>this.readTimeline(agentId,turns),
  live:agentId=>this.liveDirectory.agent(agentId),
  fetch:reads.agent,
  allowed:(agent,finish)=>this.finishAllowed(agent,finish),
  alert:(agent,{turnId,finishedAt},entries)=>this.emit({agentId:agent.id,kind:'finished',timestamp:finishedAt,...(turnId?{turnId}:{}),
   preview:buildNotificationPreview(agent,this.info()?.hostname||hostname(),'finished',undefined,entries)}),
  changed:onDisplayChange,
  journal,
 },finishSettleMs);}
 async connect(onAuthenticated?:()=>void){await this.connectSession();const info=this.info();if(!info||info.features?.explicitEventSubscriptions!==true){await this.sdk.close();throw Error('EXPLICIT_SUBSCRIPTIONS_REQUIRED')}if(this.config.daemonServerId&&info.serverId!==this.config.daemonServerId){await this.sdk.close();throw Error('DAEMON_IDENTITY_CHANGED')}
 onAuthenticated?.();
 this.serverId=info.serverId;this.journal?.retireGeneration(info.serverId,this.generation);
 this.unlisten=this.sdk.subscribeRawMessages(message=>{
 if(message.type==='agent_attention_required'){const p=message.payload;if(p.reason!=='permission'){
 const timestamp=Date.parse(p.timestamp);
 if(Number.isSafeInteger(timestamp)&&timestamp>=0)this.readTerminal(p.agentId,{timestamp,kind:p.reason});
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
 liveActivitySnapshot(){const agents=this.liveDirectory.snapshot();return agents?{daemonServerId:this.serverId,hostName:this.info()?.hostname||hostname(),agents:agents.map(agent=>{const state=this.finishedTurns.state(agent.id);return state==='quiet'?{...agent,quietFinish:true}:state==='settling'?{...agent,finishSettling:true}:agent}),workspaces:this.liveDirectory.workspaces(),requestWorkspace:(id:string)=>this.liveDirectory.requestWorkspace(id)}:null}
 /** Every accepted view of a conversation passes through here, whichever source saw it. */
 private observe(agent:AgentSnapshotPayload,previous?:AgentSnapshotPayload){
  this.finishedTurns.observe(agent,previous);
  this.observeError(agent);
  // Without a previous view the poll checks what the directory may have missed.
  if(previous&&previous.requiresAttention===agent.requiresAttention&&previous.lastUserMessageAt===agent.lastUserMessageAt)return;
  const spokeAt=clock(agent.lastUserMessageAt);
  if(ownerRead(agent,previous))this.journal?.syncAttention(agent.id,false,null);
  else if(spokeAt!==null&&!this.finishedTurns.isQueuedMessage(agent))this.journal?.syncAttention(agent.id,true,spokeAt);
 }
 /** Paseo raises `updatedAt` with every change of a turn, so a late answer cannot pass for the current state. */
 private newest(agent:AgentSnapshotPayload){
  const live=this.liveDirectory.agent(agent.id);
  return live&&Date.parse(live.updatedAt)>=Date.parse(agent.updatedAt)?live:agent;
 }
 /** The daemon's event says only that something ended. The directory usually told which turn already. */
 private readTerminal(agentId:string,event:{timestamp:number;kind:string}){
  const pending=this.terminalReads.get(agentId);
  if(pending){
   const latest=pending.next??pending;
   if(event.timestamp>latest.timestamp||event.timestamp===latest.timestamp&&event.kind!==latest.kind)pending.next=event;
   return;
  }
  const read:TerminalRead={...event};this.terminalReads.set(agentId,read);
  const recoverLiveTurn=this.liveDirectory.captureTerminalRecovery(agentId);
  void this.sdk.fetchAgent({agentId,timeout:15000}).catch(()=>null).then(value=>{
   if(this.closed)return;
   this.terminalReads.delete(agentId);
   const agent=value?.agent,at=clock(agent?.attentionTimestamp);
   // A later attention does not belong to this event.
   if(agent?.id===agentId&&at!==null&&at<=event.timestamp){
    // The event can overtake the directory update for the same finish.
    const finish=finishedTurn(this.liveDirectory.agent(agentId),agent);
    if(this.newest(agent)===agent){if(finish)this.finishedTurns.ended(agent,finish);else this.finishedTurns.unread(agent)}
    this.observeError(agent);
    if(isUnreadFinish(agent)||isUnreadError(agent))recoverLiveTurn?.(agent,isUnreadError(agent)?'error':'finished',at);
   }
   if(read.next)this.readTerminal(agentId,read.next);
  });
 }
 /** An error alerts from the view that shows it: nothing it waits for could change it, and the next turn clears it. */
 private observeError(agent:AgentSnapshotPayload){
  const timestamp=clock(agent.attentionTimestamp);
  if(timestamp===null||!isUnreadError(agent)||(clock(agent.lastUserMessageAt)??0)>timestamp
   ||timestamp+LIMITS.snapshotMs<=Date.now()||this.errorsSeen.get(agent.id)===timestamp)return;
  this.remember(this.errorsSeen,agent.id,timestamp);
  const event:Attention={agentId:agent.id,kind:'error',timestamp,preview:buildNotificationPreview(agent,this.info()?.hostname||hostname(),'error')};
  if(!quietCandidate(agent)){this.emit(event);return}
  let current=true;
  void this.verdict(agent,'error',view=>current=isUnreadError(view)&&clock(view.attentionTimestamp)===timestamp).then(verdict=>{
   if(this.closed||!current)return;
   const held=this.apply(event,verdict,errorDeferral(this.serverId,agent.id,timestamp));
   if(held)this.emit(held);
  });
 }
 /** Decisions 0004 and 0005 for a finished turn. A turn read that shows another state retires it. */
 private async finishAllowed(agent:AgentSnapshotPayload,finish:Finish){
  if(!quietCandidate(agent))return true;
  let current=true;
  const verdict=await classify(agent,'finished',{...this.agentReads(),turnStarter:target=>finish.byOwner?Promise.resolve({turnId:finish.turnId??'',by:'user' as const})
   :this.readTurnStarter(target,view=>current=isUnreadFinish(view,finish.attentionAt))});
  return current&&verdict.action==='deliver';
 }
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
  const routed=new DaemonClient(routedClientConfig(scopeId,createHostChannelTransport(this.sdk,serverId,scopeId,routeId)));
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
  const page=await this.readTimeline(agent.id,1);
  // The page must describe the same turn the alert came from.
  if(!page?.agent||!accept(page.agent))return null;
  const starter=turnStarterFrom(page.entries,{turnId,wholeTurn:page.wholeTurn,hasOlder:page.hasOlder});
  // Only the owner's claim is final: they can still steer a turn an agent started.
  if(starter?.by==='user')this.remember(this.turnStarters,agent.id+'\n'+starter.turnId,starter);
  return starter;
 }
 /** A bounded canonical tail in a preview slot; whole turns when asked for and the daemon pages by turn. */
 private async readTimeline(agentId:string,turns?:number){
  const wholeTurn=turns!==undefined&&(this.info()?.features as Record<string,unknown>|undefined)?.wholeTurnTimeline===true;
  const timeline=await this.withPreviewSlot(()=>this.sdk.fetchAgentTimeline(agentId,{direction:'tail',projection:'canonical',timeout:5000,
   ...(wholeTurn?{wholeTurns:true,limit:turns}:{limit:turns===undefined?30:100})}));
  if(timeline.agentId!==agentId)return null;
  // A page with a hole still shows the conversation, but proves nothing about its turns.
  const whole=!timeline.staleCursor&&!timeline.gap;
  return {agent:timeline.agent,entries:whole?timeline.entries:[],wholeTurn,hasOlder:!whole||timeline.hasOlder===true};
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
   const agent=value?.agent||null;if(agent)this.observe(this.newest(agent));this.journal?.syncRequests(this.serverId,agentId,this.generation,agent?.pendingPermissions||[]);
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
 for(const a of agents){this.journal?.syncRequests(this.serverId,a.id,this.generation,a.pendingPermissions);this.rememberRequests(a.id,a);const current=this.newest(a);this.observe(current);
  // The daemon's event is already being read for this conversation.
  if(!this.terminalReads.has(a.id))this.finishedTurns.unread(current)}
 for(const a of agents)for(const request of a.pendingPermissions)this.emitRequest(a.id,request);
 return {...this.notificationSnapshot(),hostName:(info.hostname||hostname()).slice(0,256),measuredAt:Date.now()};}finally{this.requestReads.delete(read)}}
 async close(){this.closed=true;this.liveDirectory.stop();this.finishedTurns.stop();this.callbacks.clear();this.errorsSeen.clear();this.previewAgents.clear();this.pendingTasks.clear();this.turnStarters.clear();this.requestVerdicts.clear();this.terminalReads.clear();this.requestReads.clear();this.unlisten?.();await this.subscription?.release().catch(()=>{});await this.sdk.close()}
}
