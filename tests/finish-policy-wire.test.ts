import test,{type TestContext} from 'node:test';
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
const SETTLE=300,ID='conversation';
const pair={pairId:'11111111-1111-4111-8111-111111111111',rootKey:Buffer.alloc(32,7).toString('base64url'),hostToken:'synthetic',active:true};
const project={projectKey:'project',projectName:'Synthetic project',checkout:{cwd:'/synthetic/project',isGit:false,currentBranch:null,remoteUrl:null,isPaseoOwnedWorktree:false,mainRepoRoot:null}};
const waiting={waitingOn:1,backgroundWork:{count:1,runningCount:1}},idle={waitingOn:0,backgroundWork:{count:0,runningCount:0,heartbeatCount:0}};
const heartbeat={waitingOn:0,backgroundWork:{count:1,runningCount:0,heartbeatCount:1}};

async function until(done:()=>boolean,message:string){for(let i=0;i<200;i++){if(done())return;await sleep(25)}throw Error(message)}

async function host(t:TestContext,fields:Record<string,unknown>={}){
 const start=Date.now()-3600_000;
 let agent:AgentSnapshotPayload=AgentSnapshotPayloadSchema.parse({id:ID,provider:'claude',cwd:'/synthetic/project',model:null,
  createdAt:new Date(start).toISOString(),updatedAt:new Date(start).toISOString(),lastUserMessageAt:null,status:'idle',activeTurn:null,
  capabilities:{supportsStreaming:true,supportsSessionPersistence:true,supportsDynamicModes:false,supportsMcpServers:false,supportsReasoningStream:false,supportsToolInvocations:true},
  currentModeId:null,availableModes:[],pendingPermissions:[],persistence:null,title:'Synthetic',labels:{},...fields});
 const entries:ReturnType<typeof AgentTimelineEntryPayloadSchema.parse>[]=[];
 let sequence=0,turns=0,lastClock=0;
 // Distinct clocks keep every step ordered however fast the test runs.
 const now=()=>{lastClock=Math.max(Date.now(),lastClock+1);return new Date(lastClock).toISOString()};
 const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const send=(message:unknown)=>{for(const socket of server.clients)socket.send(JSON.stringify(wrapSessionMessage(SessionOutboundMessageSchema.parse(message))))};
 server.on('connection',socket=>socket.on('message',data=>{
  const reply=(message:unknown)=>socket.send(JSON.stringify(wrapSessionMessage(SessionOutboundMessageSchema.parse(message))));
  const frame=JSON.parse(data.toString()),m=frame.message;
  if(frame.type==='hello')reply({type:'status',payload:{status:'server_info',serverId:'synthetic-daemon',hostname:'Synthetic host',version:'0.22.4',features:{explicitEventSubscriptions:true,ownedSubscriptions:true,wholeTurnTimeline:true}}});
  else if(frame.type==='ping')socket.send(JSON.stringify({type:'pong'}));
  else if(m?.type==='session.events.set_subscription.request')reply({type:'session.events.set_subscription.response',payload:{requestId:m.requestId,subscriptionId:'events'}});
  else if(m?.type==='fetch_agents_request')reply({type:'fetch_agents_response',payload:{requestId:m.requestId,...(m.subscribe?{subscriptionId:'agents'}:{}),entries:[{agent,project}],pageInfo:{nextCursor:null,prevCursor:null,hasMore:false}}});
  else if(m?.type==='fetch_agent_request')reply({type:'fetch_agent_response',payload:{requestId:m.requestId,agent,project:null,error:null}});
  else if(m?.type==='fetch_agent_timeline_request')reply({type:'fetch_agent_timeline_response',payload:{requestId:m.requestId,agentId:ID,agent,direction:'tail',projection:'canonical',epoch:'e',reset:false,staleCursor:false,gap:false,
   window:{minSeq:1,maxSeq:entries.length,nextSeq:entries.length+1},startCursor:null,endCursor:null,hasOlder:false,hasNewer:false,entries,error:null}});
  else if(m?.type==='subscription.release.request')reply({type:'subscription.release.response',payload:{requestId:m.requestId,subscriptionId:m.subscriptionId}});
 }));
 const push=(changes:Record<string,unknown>)=>{agent=AgentSnapshotPayloadSchema.parse({...agent,updatedAt:now(),...changes});
  send({type:'agent_update',payload:{kind:'upsert',agent,subscriptionId:'agents',seq:++sequence}})};
 const row=(item:Record<string,unknown>)=>{const seq=entries.length+1;
  entries.push(AgentTimelineEntryPayloadSchema.parse({provider:'claude',turnId:'t'+turns,item,timestamp:now(),seqStart:seq,seqEnd:seq,sourceSeqRanges:[{startSeq:seq,endSeq:seq}],collapsed:[]}))};
 const clear={requiresAttention:false,attentionReason:null,attentionTimestamp:null};
 const begin=(changes:Record<string,unknown>={})=>{turns++;push({status:'running',activeTurn:{turnId:'t'+turns,startedAt:now()},...changes})};
 const daemon={
  /** The owner's message starts a turn and clears the unread mark. */
  ownerTurn(){begin(clear);row({type:'user_message',text:'synthetic'});push({lastUserMessageAt:now()})},
  /** The owner joins the running turn. */
  steer(){row({type:'user_message',text:'synthetic'});push({lastUserMessageAt:now()})},
  /** A heartbeat, background command or sub-agent notice starts a turn. A foreground notice clears the unread mark. */
  selfTurn(foreground=false){begin(foreground?clear:{});
   row({type:'tool_call',name:'heartbeat',callId:'paseo-system:'+turns,status:'completed',detail:{type:'unknown',input:null,output:null},error:null})},
  finish(changes:Record<string,unknown>={},order:'directory'|'event'|'silent'='silent'){
   row({type:'assistant_message',text:'reply of turn '+turns});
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
  change:push,
 };
 const dir=await mkdtemp(join(tmpdir(),'moremote-finish-')),journal=new OperationJournal(join(dir,'journal.sqlite'));
 const alerts:Attention[]=[];
 const connect=async(live=true)=>{
  const client=new OfficialClient({version:1,clientId:'moremote-cli-finish-test',target:'tcp://127.0.0.1:'+address.port+'?password=synthetic',paseoHome:dir,allowLoopbackHttp:true,cloudEnabled:false,pairs:[]},journal,undefined,SETTLE);
  client.onAttention(event=>{alerts.push(event);void queueAttention(journal,pair,event)});
  await client.connect();
  if(live){client.setLiveActivityEnabled(true,false);await until(()=>client.liveActivitySnapshot()!==null,'DIRECTORY_NOT_READY')}
  return client;
 };
 const clients:OfficialClient[]=[];
 t.after(async()=>{for(const client of clients)await client.close().catch(()=>{});journal.close();for(const socket of server.clients)socket.terminate();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true})});
 const open=async(live=true)=>{const client=await connect(live);clients.push(client);return client};
 return {daemon,open,alerts,queued:()=>journal.attention(pair.pairId,Date.now()).length,journal,
  /** Long enough for every read and the settle time, with a directory poll in between. */
  quiet:async(client:OfficialClient)=>{await sleep(100);await client.snapshot();await sleep(SETTLE*2);await client.snapshot();await sleep(150)},
  arrives:(count:number)=>until(()=>alerts.length>=count,'ALERT_MISSING: '+alerts.length+' of '+count)};
}
const bodies=(alerts:Attention[])=>alerts.map(alert=>alert.preview?.body);

test('the owner\'s turn alerts at once while sub-agents run, and the turn that starts 28 seconds later adds nothing',async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.ownerTurn();h.daemon.finish(waiting);
 await h.arrives(1);
 // The original report: a sub-agent's notice starts a turn and clears the unread mark.
 h.daemon.selfTurn(true);await h.quiet(client);
 h.daemon.finish(waiting);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 1']);
});

test('the owner\'s turn alerts even when the next turn begins before anything was read',async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.ownerTurn();h.daemon.finish(waiting);h.daemon.selfTurn(true);
 await h.arrives(1);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 1']);
 // A self-started turn becomes the owner's when they speak in it.
 h.daemon.steer();h.daemon.finish(waiting);
 await h.arrives(2);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 1','reply of turn 2']);
});

for(const order of ['directory','event'] as const)test(`one finish reported by the directory, the daemon and the poll alerts once (${order} first)`,async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.ownerTurn();h.daemon.finish(waiting,order);
 await h.arrives(1);await h.quiet(client);
 assert.equal(h.alerts.length,1);assert.equal(h.queued(),1);
 // A self-started finish that awaits a background command also gets the daemon's event.
 h.daemon.selfTurn();h.daemon.finish(waiting,order);await h.quiet(client);
 assert.equal(h.alerts.length,1);
});

test('self-started turns stay silent while something is awaited; the last one alerts once and replaces the older alert',async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.ownerTurn();h.daemon.finish(waiting);await h.arrives(1);
 h.daemon.selfTurn();h.daemon.finish(waiting);await h.quiet(client);
 assert.equal(h.alerts.length,1,'still waiting');
 assert.equal(client.liveActivitySnapshot()?.agents[0].requiresAttention,true,'the unread mark is untouched');
 assert.equal(client.liveActivitySnapshot()?.agents[0].quietFinish,true,'the lock screen stays silent too');
 // The unread mark still carries the first finish's clock; the last finish is a new alert.
 h.daemon.selfTurn();h.daemon.finish(idle);
 await h.arrives(2);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 1','reply of turn 3']);
 assert.ok(h.alerts[1].timestamp>h.alerts[0].timestamp);
 assert.equal(client.liveActivitySnapshot()?.agents[0].quietFinish,undefined);
 assert.equal(h.queued(),1,'the newer alert replaces the older one, and the poll keeps it');
});

test('a background command that ends starts its turn first: the finish before it does not count as the last',async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.selfTurn();h.daemon.finish(waiting);await sleep(100);
 h.daemon.change(idle);await sleep(SETTLE/3);
 h.daemon.selfTurn();await h.quiet(client);
 assert.equal(h.alerts.length,0);
 h.daemon.finish(idle);await h.arrives(1);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 2']);
});

test('a recurring heartbeat alerts for its last run only',async t=>{
 const h=await host(t),client=await h.open();
 for(let run=0;run<2;run++){h.daemon.selfTurn();h.daemon.finish(heartbeat);await h.quiet(client)}
 assert.equal(h.alerts.length,0);
 // Paseo completes the schedule right after its last run ends.
 h.daemon.change(idle);await h.arrives(1);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 2']);
});

test('a silent finish the owner has read never alerts later',async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.selfTurn();h.daemon.finish(waiting);await sleep(150);
 h.daemon.read();h.daemon.change(idle);await h.quiet(client);
 assert.equal(h.alerts.length,0);
});

test('a question and an error alert at once while work is awaited',async t=>{
 const h=await host(t,waiting),client=await h.open();
 h.daemon.selfTurn();h.daemon.ask();await h.arrives(1);
 h.daemon.change({pendingPermissions:[]});h.daemon.fail();await h.arrives(2);await h.quiet(client);
 assert.deepEqual(h.alerts.map(alert=>alert.kind),['question','error']);
});

test('without a live directory the poll applies the same rule, and a restart repeats nothing',async t=>{
 const h=await host(t);
 h.daemon.selfTurn();h.daemon.finish(waiting);
 const first=await h.open(false);await h.quiet(first);
 assert.equal(h.alerts.length,0,'a self-started turn, still waiting');
 h.daemon.change(idle);await first.snapshot();await h.arrives(1);
 await until(()=>h.queued()===1,'NOT_QUEUED');await first.close();
 const second=await h.open(false);await h.quiet(second);
 assert.equal(h.alerts.length,1);
 h.daemon.ownerTurn();h.daemon.finish(waiting);await second.snapshot();await h.arrives(2);
 assert.equal(h.alerts[1].preview?.body,'reply of turn 2');
});

test('a turn without evidence of who started it alerts as before',async t=>{
 const h=await host(t,waiting),client=await h.open(false);
 h.daemon.change({status:'idle',requiresAttention:true,attentionReason:'finished',attentionTimestamp:new Date().toISOString()});
 await client.snapshot();await h.arrives(1);await h.quiet(client);
 assert.equal(h.alerts.length,1);
});

test('a Bot keeps its own rule, and a delegated conversation never alerts',async t=>{
 const bot=await host(t,{labels:{'moremote.bot':'1'}}),botClient=await bot.open();
 bot.daemon.selfTurn();bot.daemon.finish(waiting,'directory');await bot.arrives(1);await bot.quiet(botClient);
 assert.equal(bot.alerts.length,1,'its wake completion is the one summary');
 const child=await host(t,{labels:{'paseo.parent-agent-id':'synthetic-parent'}}),childClient=await child.open();
 child.daemon.ownerTurn();child.daemon.finish(waiting);await child.quiet(childClient);
 assert.equal(child.alerts.length,0);
});
