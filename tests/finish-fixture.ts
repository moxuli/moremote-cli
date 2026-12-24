import type {TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {AgentSnapshotPayloadSchema,AgentTimelineEntryPayloadSchema,SessionOutboundMessageSchema,wrapSessionMessage,type AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {OfficialClient,type Attention} from '../src/official-client.ts';
import {OperationJournal} from '../src/journal.ts';
import {queueAttention} from '../src/runtime.ts';

// Decision 0006 over the real SDK wire. The synthetic daemon behaves as Paseo does: it reports a
// finish in the directory, and keeps back its own event while the conversation awaits agents.
export const SETTLE=300,ID='conversation';
export const pair={pairId:'11111111-1111-4111-8111-111111111111',rootKey:Buffer.alloc(32,7).toString('base64url'),hostToken:'synthetic',active:true};
const project={projectKey:'project',projectName:'Synthetic project',checkout:{cwd:'/synthetic/project',isGit:false,currentBranch:null,remoteUrl:null,isPaseoOwnedWorktree:false,mainRepoRoot:null}};
export const waiting={waitingOn:1,backgroundWork:{count:1,runningCount:1}},idle={waitingOn:0,backgroundWork:{count:0,runningCount:0,heartbeatCount:0}};
export const heartbeat={waitingOn:0,backgroundWork:{count:1,runningCount:0,heartbeatCount:1}};

export async function until(done:()=>boolean,message:string){for(let i=0;i<800;i++){if(done())return;await sleep(25)}throw Error(message)}

export async function host(t:TestContext,fields:Record<string,unknown>={}){
 const start=Date.now()-3600_000;
 let agent:AgentSnapshotPayload=AgentSnapshotPayloadSchema.parse({id:ID,provider:'claude',cwd:'/synthetic/project',model:null,
  createdAt:new Date(start).toISOString(),updatedAt:new Date(start).toISOString(),lastUserMessageAt:null,status:'idle',activeTurn:null,
  capabilities:{supportsStreaming:true,supportsSessionPersistence:true,supportsDynamicModes:false,supportsMcpServers:false,supportsReasoningStream:false,supportsToolInvocations:true},
  currentModeId:null,availableModes:[],pendingPermissions:[],persistence:null,title:'Synthetic',labels:{},...fields});
 const entries:ReturnType<typeof AgentTimelineEntryPayloadSchema.parse>[]=[];
 let sequence=0,turns=0,lastClock=0;
 // Distinct clocks keep every step ordered however fast the test runs.
 const now=()=>{lastClock=Math.max(Date.now(),lastClock+1);return new Date(lastClock).toISOString()};
 /** The next answer of one kind is written now and delivered on release, as over a slow connection. */
 const gates=new Map<string,{reached:()=>void;release:Promise<void>}>();
 const hold=(type:string)=>{const release=Promise.withResolvers<void>();let seen=false;
  gates.set(type,{reached:()=>{seen=true},release:release.promise});return {reached:()=>until(()=>seen,'NOT_REQUESTED: '+type),release:release.resolve}};
 const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const send=(message:unknown)=>{for(const socket of server.clients)socket.send(JSON.stringify(wrapSessionMessage(SessionOutboundMessageSchema.parse(message))))};
 server.on('connection',socket=>socket.on('message',data=>{
  const frame=JSON.parse(data.toString()),m=frame.message;
  const reply=(message:unknown)=>{
   const text=JSON.stringify(wrapSessionMessage(SessionOutboundMessageSchema.parse(message))),gate=gates.get(m?.type);
   if(!gate||m.subscribe){socket.send(text);return}
   gates.delete(m.type);gate.reached();void gate.release.then(()=>socket.send(text));
  };
  if(frame.type==='hello')reply({type:'status',payload:{status:'server_info',serverId:'synthetic-daemon',hostname:'Synthetic host',version:'0.22.4',features:{explicitEventSubscriptions:true,ownedSubscriptions:true,wholeTurnTimeline:true}}});
  else if(frame.type==='ping')socket.send(JSON.stringify({type:'pong'}));
  else if(m?.type==='session.events.set_subscription.request')reply({type:'session.events.set_subscription.response',payload:{requestId:m.requestId,subscriptionId:'events'}});
  else if(m?.type==='fetch_agents_request')reply({type:'fetch_agents_response',payload:{requestId:m.requestId,...(m.subscribe?{subscriptionId:'agents'}:{}),entries:[{agent,project}],pageInfo:{nextCursor:null,prevCursor:null,hasMore:false}}});
  else if(m?.type==='fetch_agent_request')reply({type:'fetch_agent_response',payload:{requestId:m.requestId,agent,project:null,error:null}});
  else if(m?.type==='fetch_agent_timeline_request')reply({type:'fetch_agent_timeline_response',payload:{requestId:m.requestId,agentId:ID,agent,direction:'tail',projection:'canonical',epoch:'e',reset:false,staleCursor:false,gap:mode.timeline==='gap',
   window:{minSeq:1,maxSeq:entries.length,nextSeq:entries.length+1},startCursor:null,endCursor:null,hasOlder:false,hasNewer:false,entries,error:mode.timeline==='fail'?'synthetic failure':null}});
  else if(m?.type==='subscription.release.request')reply({type:'subscription.release.response',payload:{requestId:m.requestId,subscriptionId:m.subscriptionId}});
 }));
 const push=(changes:Record<string,unknown>)=>{agent=AgentSnapshotPayloadSchema.parse({...agent,updatedAt:now(),...changes});
  send({type:'agent_update',payload:{kind:'upsert',agent,subscriptionId:'agents',seq:++sequence}})};
 const row=(item:Record<string,unknown>,fields:Record<string,unknown>={})=>{const seq=entries.length+1;
  entries.push(AgentTimelineEntryPayloadSchema.parse({provider:'claude',turnId:'t'+turns,...fields,item,timestamp:now(),seqStart:seq,seqEnd:seq,sourceSeqRanges:[{startSeq:seq,endSeq:seq}],collapsed:[]}))};
 const clear={requiresAttention:false,attentionReason:null,attentionTimestamp:null};
 const begin=(changes:Record<string,unknown>={})=>{turns++;push({status:'running',activeTurn:{turnId:'t'+turns,startedAt:now()},...changes})};
 /** A completed turn's last reply carries its metrics; a stopped one has none. */
 const reply=(completed=true)=>row({type:'assistant_message',text:'reply of turn '+turns},completed?{turnMetrics:[{id:'model',label:'Model',value:'synthetic'}]}:{});
 /** What the timeline read answers from now on. */
 const mode:{timeline:'ok'|'gap'|'fail'}={timeline:'ok'};
 const daemon={
  /** The owner's message starts a turn and clears the unread mark. */
  ownerTurn(clocked=true){begin(clear);row({type:'user_message',text:'synthetic'});if(clocked)push({lastUserMessageAt:now()})},
  /** The owner joins the running turn. */
  steer(){row({type:'user_message',text:'synthetic'});push({lastUserMessageAt:now()})},
  /** A heartbeat, background command or sub-agent notice starts a turn. A foreground notice clears the unread mark. */
  selfTurn(foreground=false){begin(foreground?clear:{});
   row({type:'tool_call',name:'heartbeat',callId:'paseo-system:'+turns,status:'completed',detail:{type:'unknown',input:null,output:null},error:null})},
  finish(changes:Record<string,unknown>={},order:'directory'|'event'|'silent'='silent',wordless=false){
   if(!wordless)reply();
   const attention=agent.requiresAttention?{}:{requiresAttention:true,attentionReason:'finished',attentionTimestamp:now()};
   const event=()=>send({type:'agent_attention_required',payload:{subscriptionId:'events',agentId:ID,reason:'finished',timestamp:now(),shouldNotify:false}});
   if(order==='event'){agent=AgentSnapshotPayloadSchema.parse({...agent,updatedAt:now(),status:'idle',activeTurn:null,...attention,...changes});event()}
   push({status:'idle',activeTurn:null,...attention,...changes});
   if(order==='directory')event();
  },
  fail(){push({status:'error',activeTurn:null,requiresAttention:true,attentionReason:'error',attentionTimestamp:now(),lastError:'synthetic failure'});
   send({type:'agent_attention_required',payload:{subscriptionId:'events',agentId:ID,reason:'error',timestamp:now(),shouldNotify:false}})},
  ask(){const request={id:'request',provider:'claude',name:'AskUserQuestion',kind:'question',input:{questions:[{question:'Which color?',options:[{label:'Red'}]}]}};
   push({pendingPermissions:[request]});send({type:'agent_permission_request',payload:{subscriptionId:'events',agentId:ID,request}})},
  read(){push(clear)},
  /** A message is queued: its turn follows at once, and Paseo marks no finish for the one before. */
  followedBy(sender:'owner'|'agent',completed=true){reply(completed);if(sender==='owner')daemon.ownerTurn();else daemon.selfTurn(true)},
  /** Written between turns: Paseo gives the row a turn of its own and moves updatedAt. */
  notice(kind:'notification'|'task'|'compaction'|'untagged'='notification'){
   row(kind==='notification'?{type:'notification',level:'info',message:'synthetic notice'}
    :kind==='compaction'?{type:'compaction',status:'completed',trigger:'auto'}
    :kind==='untagged'?{type:'assistant_message',text:'synthetic row outside any turn'}
    :{type:'tool_call',name:'task_notification',callId:'task_notification_'+entries.length,status:'completed',detail:{type:'plain_text',text:'synthetic report'},error:null},
    {turnId:kind==='untagged'?undefined:'alone-'+entries.length});push({})},
  /** Paseo sends its event again, as a reconnected client may see it. */
  repeatEvent(){send({type:'agent_attention_required',payload:{subscriptionId:'events',agentId:ID,reason:'finished',timestamp:now(),shouldNotify:false}})},
  remove(){send({type:'agent_update',payload:{kind:'remove',agentId:ID,subscriptionId:'agents',seq:++sequence}})},
  change:push,
  current:()=>agent,
 };
 const dir=await mkdtemp(join(tmpdir(),'moremote-finish-')),journal=new OperationJournal(join(dir,'journal.sqlite'));
 const alerts:Attention[]=[];
 // As in the companion's loop, one alert is stored after another; `alerts` lists the stored ones.
 let stored=Promise.resolve();
 const connect=async(live:boolean,settle:number)=>{
  const client=new OfficialClient({version:1,clientId:'moremote-cli-finish-test',target:'tcp://127.0.0.1:'+address.port+'?password=synthetic',paseoHome:dir,allowLoopbackHttp:true,cloudEnabled:false,pairs:[]},journal,undefined,settle);
  client.onAttention(event=>{stored=stored.then(async()=>{await queueAttention(journal,pair,event);alerts.push(event)})});
  await client.connect();
  if(live){client.setLiveActivityEnabled(true,false);await until(()=>client.liveActivitySnapshot()!==null,'DIRECTORY_NOT_READY')}
  return client;
 };
 const clients:OfficialClient[]=[];
 t.after(async()=>{for(const client of clients)await client.close().catch(()=>{});await stored;journal.close();for(const socket of server.clients)socket.terminate();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true})});
 const open=async(live=true,settle=SETTLE)=>{const client=await connect(live,settle);clients.push(client);return client};
 return {daemon,mode,open,hold,alerts,journal,queued:()=>journal.attention(pair.pairId,Date.now()).length,
  /** The undelivered alerts, by the time their envelope carries. */
  queue:()=>journal.attention(pair.pairId,Date.now()).map(row=>({...alerts.find(alert=>alert.timestamp===row.body.envelope.issuedAt)!,id:row.id})),
  /** Long enough for every read and the settle time, with a directory poll in between. */
  quiet:async(client:OfficialClient)=>{await sleep(100);await client.snapshot();await sleep(SETTLE*2);await client.snapshot();await sleep(150)},
  arrives:(count:number)=>until(()=>alerts.length>=count,'ALERT_MISSING: '+alerts.length+' of '+count)};
}
export const bodies=(alerts:Attention[])=>alerts.map(alert=>alert.preview?.body);
