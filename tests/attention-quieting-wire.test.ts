import test from 'node:test';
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

const base=Date.now();
const iso=(offset:number)=>new Date(base+offset).toISOString();
function snapshot(id:string,fields:Record<string,unknown>={}):AgentSnapshotPayload{
 return AgentSnapshotPayloadSchema.parse({id,provider:'claude',cwd:'/synthetic/project',model:null,createdAt:iso(-7200_000),updatedAt:iso(0),lastUserMessageAt:iso(-3600_000),status:'idle',
  capabilities:{supportsStreaming:true,supportsSessionPersistence:true,supportsDynamicModes:false,supportsMcpServers:false,supportsReasoningStream:false,supportsToolInvocations:true},
  currentModeId:null,availableModes:[],pendingPermissions:[],persistence:null,title:id,labels:{},...fields});
}
const finished=(id:string,labels:Record<string,string>,fields:Record<string,unknown>={})=>snapshot(id,{labels,requiresAttention:true,attentionReason:'finished',attentionTimestamp:iso(-10),activeTurn:null,...fields});
const question=(id:string)=>({id,provider:'claude',name:'AskUserQuestion',kind:'question',input:{questions:[{question:'Which color?',options:[{label:'Red'},{label:'Blue'}]}]}});
const asking=(id:string,labels:Record<string,string>,turnId:string|null='t2',ids=['request-'+id])=>snapshot(id,{labels,status:'running',activeTurn:turnId?{turnId,startedAt:iso(-60_000)}:null,
 pendingPermissions:ids.map(question)});

const entry=(seq:number,turnId:string,item:Record<string,unknown>)=>AgentTimelineEntryPayloadSchema.parse({provider:'claude',turnId,item,timestamp:iso(-1000+seq),seqStart:seq,seqEnd:seq,sourceSeqRanges:[{startSeq:seq,endSeq:seq}],collapsed:[]});
const userTurn=[entry(1,'t1',{type:'user_message',text:'synthetic'}),entry(2,'t1',{type:'assistant_message',text:'done'})];
const agentTurn=(sender:string)=>[entry(3,'t2',{type:'tool_call',name:'agent_message',callId:'c3',status:'completed',detail:{type:'unknown',input:null,output:null},error:null,
 agentMessage:{event:'message',text:'synthetic',sender:{id:sender,title:'Synthetic Bot'}}}),entry(4,'t2',{type:'assistant_message',text:'done'})];
const ownerTurn=(turnId:string,from:number)=>userTurn.map(row=>({...row,seqStart:row.seqStart+from,seqEnd:row.seqEnd+from,turnId}));
const bot=snapshot('synthetic-bot',{labels:{'moremote.bot':'1'}});
const managedBy={'moremote.supervisor':bot.id};

type Timeline=ReturnType<typeof entry>[];
/** A synthetic daemon. Turn reads (whole-turn pages) run their hook first and may report a gap. */
async function daemon(agents:Map<string,AgentSnapshotPayload>,timelines:Map<string,Timeline>,options:{aliases?:Map<string,AgentSnapshotPayload>;beforeTurnRead?:Map<string,()=>Promise<void>>;gaps?:Set<string>}={}){
 const server=new WebSocketServer({host:'127.0.0.1',port:0});
 const state={timelineRequests:[] as any[],inflight:0,maxInflight:0};
 server.on('connection',socket=>{
  const reply=(message:unknown)=>socket.send(JSON.stringify(wrapSessionMessage(SessionOutboundMessageSchema.parse(message))));
  socket.on('message',data=>{
   const frame=JSON.parse(data.toString());
   if(frame.type==='hello')reply({type:'status',payload:{status:'server_info',serverId:'synthetic-daemon',hostname:'Synthetic host',version:'0.15.3',features:{explicitEventSubscriptions:true,wholeTurnTimeline:true}}});
   else if(frame.type==='ping')socket.send(JSON.stringify({type:'pong'}));
   else if(frame.type==='session'){
    const m=frame.message;
    if(m.type==='session.events.set_subscription.request')reply({type:'session.events.set_subscription.response',payload:{requestId:m.requestId,subscriptionId:'synthetic-subscription'}});
    else if(m.type==='fetch_agent_request')reply({type:'fetch_agent_response',payload:{requestId:m.requestId,agent:agents.get(m.agentId)??options.aliases?.get(m.agentId)??null,project:null,error:null}});
    else if(m.type==='fetch_agent_timeline_request')void (async()=>{
     state.timelineRequests.push(m);state.maxInflight=Math.max(state.maxInflight,++state.inflight);
     await sleep(40);
     if(m.wholeTurns)await options.beforeTurnRead?.get(m.agentId)?.();
     state.inflight--;
     const entries=timelines.get(m.agentId)??[];
     if(socket.readyState!==socket.OPEN)return;
     reply({type:'fetch_agent_timeline_response',payload:{requestId:m.requestId,agentId:m.agentId,agent:agents.get(m.agentId)??null,direction:'tail',projection:'canonical',epoch:'synthetic-epoch',reset:false,staleCursor:false,gap:m.wholeTurns===true&&options.gaps?.has(m.agentId)===true,
      window:{minSeq:1,maxSeq:entries.length,nextSeq:entries.length+1},startCursor:null,endCursor:null,hasOlder:false,hasNewer:false,entries,error:null}});
    })();
    else if(m.type==='subscription.release.request')reply({type:'subscription.release.response',payload:{requestId:m.requestId,subscriptionId:m.subscriptionId}});
   }
  });
 });
 await once(server,'listening');
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const send=(message:unknown)=>{for(const socket of server.clients)socket.send(JSON.stringify(wrapSessionMessage(SessionOutboundMessageSchema.parse(message))))};
 const close=async()=>{for(const socket of server.clients)socket.terminate();await new Promise(resolve=>server.close(resolve))};
 return {port:address.port,send,close,state};
}
const subscriptionId='synthetic-subscription';
const finishedEvent=(agentId:string,reason='finished')=>({type:'agent_attention_required',payload:{subscriptionId,agentId,reason,timestamp:iso(0),shouldNotify:false}});
const requestEvent=(agent:AgentSnapshotPayload,index=0)=>({type:'agent_permission_request',payload:{subscriptionId,agentId:agent.id,request:agent.pendingPermissions[index]}});
const config=(dir:string,port:number)=>({version:1 as const,clientId:'moremote-cli-quiet-test',target:'tcp://127.0.0.1:'+port+'?password=synthetic-wire',paseoHome:dir,allowLoopbackHttp:true,cloudEnabled:false,pairs:[]});

test('real SDK wire: hidden children and Bot-started completions stay silent, Bot-started blockers are deferred, everything else alerts',{timeout:30000},async t=>{
 const agents=new Map<string,AgentSnapshotPayload>(),timelines=new Map<string,Timeline>();
 const add=(agent:AgentSnapshotPayload,timeline=userTurn)=>{agents.set(agent.id,agent);timelines.set(agent.id,timeline)};
 const parent=snapshot('synthetic-parent',{workspaceId:'w1'});
 add(bot);add(parent);
 add(finished('managed-by-bot',managedBy),[...userTurn,...agentTurn(bot.id)]);
 add(finished('managed-by-user',managedBy),[...agentTurn(bot.id),...ownerTurn('t3',4)]);
 add(finished('plain',{}),[...userTurn,...agentTurn(bot.id)]);
 add(finished('hidden-child',{'paseo.parent-agent-id':parent.id},{workspaceId:'w1'}));
 add(finished('bot-wake-finished',{'moremote.bot':'1'}),[...userTurn,...agentTurn('bot-wake-finished')]);
 add(asking('managed-question',managedBy),[...userTurn,...agentTurn(bot.id)]);
 add(asking('bot-wake-question',{'moremote.bot':'1'}),[...userTurn,...agentTurn('bot-wake-question')]);
 // A Bot's hidden helper, and a Bot whose own wake turn failed.
 add(asking('bot-helper',{'paseo.parent-agent-id':bot.id}),agentTurn(bot.id));
 add(snapshot('bot-wake-error',{labels:{'moremote.bot':'1'},status:'error',requiresAttention:true,attentionReason:'error',attentionTimestamp:iso(-10),activeTurn:null}),agentTurn('bot-wake-error'));
 // The daemon resolves titles too: a missing supervisor ID can match another live Bot's title.
 const aliases=new Map([['synthetic-gone-bot',snapshot('synthetic-other-bot',{labels:{'moremote.bot':'1'},title:'synthetic-gone-bot'})]]);
 add(finished('managed-by-gone',{'moremote.supervisor':'synthetic-gone-bot'}),[...userTurn,...agentTurn('synthetic-gone-bot')]);
 // The owner answers before the turn read; a newer snapshot clears the alert meanwhile.
 add(finished('cleared-later',managedBy),[...agentTurn(bot.id),...ownerTurn('t3',4)]);
 // The owner starts a new turn between the completion and the turn read.
 add(finished('switched-turn',managedBy),[...userTurn,...agentTurn(bot.id)]);
 // The same, for an error whose turn page reports a gap.
 add(snapshot('gap-error',{labels:managedBy,status:'error',requiresAttention:true,attentionReason:'error',attentionTimestamp:iso(-10),activeTurn:null}),[...userTurn,...agentTurn(bot.id)]);
 // No turn identity binds this request to the turn read.
 add(asking('managed-no-turn',managedBy,null),[...userTurn,...agentTurn(bot.id)]);
 // Two Bot questions arrive together; the second event supersedes the first read.
 add(asking('two-questions',managedBy,'t2',['request-a','request-b']),[...userTurn,...agentTurn(bot.id)]);
 const startOwnerTurn=(id:string)=>{const old=agents.get(id)!;
  agents.set(id,snapshot(id,{labels:old.labels,status:'running',activeTurn:{turnId:'t3',startedAt:iso(0)},pendingPermissions:old.pendingPermissions}));
  timelines.set(id,[...timelines.get(id)!,...ownerTurn('t3',4)])};
 const beforeTurnRead=new Map<string,()=>Promise<void>>([
  ['cleared-later',async()=>{agents.set('cleared-later',snapshot('cleared-later',{labels:managedBy}));await official.current('cleared-later')}],
  ['switched-turn',async()=>startOwnerTurn('switched-turn')],
  ['gap-error',async()=>startOwnerTurn('gap-error')],
 ]);
 const dir=await mkdtemp(join(tmpdir(),'moremote-quiet-'));
 const server=await daemon(agents,timelines,{aliases,beforeTurnRead,gaps:new Set(['gap-error'])});
 const official=new OfficialClient(config(dir,server.port),undefined,undefined,300);
 t.after(async()=>{await server.close();await official.sdk.close().catch(()=>{});await rm(dir,{recursive:true,force:true})});
 const alerts:Attention[]=[];official.onAttention(event=>alerts.push(event));
 const immediateFor=(id:string)=>alerts.filter(alert=>alert.agentId===id&&alert.deferUntil===undefined).length;
 const label=(alert:Attention)=>alert.agentId+':'+alert.kind+(alert.deferUntil===undefined?'':':deferred');
 await official.connect();
 for(const id of ['managed-by-bot','managed-by-user','plain','hidden-child','bot-wake-finished','managed-by-gone','cleared-later','switched-turn'])server.send(finishedEvent(id));
 server.send(finishedEvent('gap-error','error'));server.send(finishedEvent('bot-wake-error','error'));
 for(const id of ['managed-question','bot-wake-question','managed-no-turn','bot-helper'])server.send(requestEvent(agents.get(id)!));
 server.send(requestEvent(agents.get('two-questions')!,0));server.send(requestEvent(agents.get('two-questions')!,1));
 for(let i=0;i<40&&alerts.length<10;i++)await sleep(100);
 await sleep(800);
 assert.deepEqual(alerts.map(label).sort(),
  ['bot-helper:question:deferred','bot-wake-error:error','bot-wake-finished:finished','bot-wake-question:question','managed-by-gone:finished','managed-by-user:finished','managed-no-turn:question',
   'managed-question:question:deferred','plain:finished','two-questions:question:deferred'],
  'Bot-started blockers wait for the grace period; the Bot\'s own turns, user-started or unbound turns, the unlabelled conversation and a Bot that is not the exact supervisor alert');
 const held=alerts.find(alert=>alert.deferUntil!==undefined)!;
 assert.ok(held.deferUntil!-Date.now()>170_000&&held.deferUntil!-Date.now()<=180_000,'three minutes from first sight');
 assert.equal(alerts.find(alert=>alert.agentId==='two-questions')?.requestId,'request-b','the newer event fences the older read; the next snapshot emits request-a');
 assert.ok(server.state.maxInflight<=2,'turn reads share the two preview slots: '+server.state.maxInflight);
 assert.ok(server.state.timelineRequests.some(m=>m.wholeTurns===true&&m.limit===1&&m.projection==='canonical'),'reads one whole turn when the daemon pages by turn');
 assert.ok(!server.state.timelineRequests.some(m=>m.agentId==='plain'&&m.wholeTurns),'an unlabelled conversation pays no turn read');

 // The owner starts a turn while Bot questions are still pending; they stay the Bot's.
 for(const id of ['managed-question','two-questions'])startOwnerTurn(id);
 server.send(requestEvent(agents.get('managed-question')!));
 server.send({type:'agent_attention_required',payload:{subscriptionId,agentId:'two-questions',reason:'permission',timestamp:iso(0),shouldNotify:false}});
 await sleep(600);
 assert.equal(immediateFor('managed-question'),0,'a pending request keeps the turn it was first seen in');
 assert.equal(immediateFor('two-questions'),0,'every pending request is decided when first observed');

 // A resolved request ID that reappears in the owner's turn is a new request.
 const reused=agents.get('managed-question')!;
 server.send({type:'agent_permission_resolved',payload:{subscriptionId,agentId:reused.id,requestId:reused.pendingPermissions[0].id,resolution:{behavior:'deny',message:'synthetic'}}});
 await sleep(100);
 server.send(requestEvent(reused));
 await sleep(600);
 assert.equal(immediateFor('managed-question'),1,'the reused request is decided again, in the owner\'s turn');
});

test('closing while a quiet decision is pending never touches the closed journal',{timeout:30000},async t=>{
 const agents=new Map<string,AgentSnapshotPayload>(),timelines=new Map<string,Timeline>();
 const managed=asking('closing-question',managedBy);
 agents.set(bot.id,bot);agents.set(managed.id,managed);timelines.set(managed.id,[...userTurn,...ownerTurn('t2',2)]);
 const reading=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 const dir=await mkdtemp(join(tmpdir(),'moremote-quiet-close-'));
 const server=await daemon(agents,timelines,{beforeTurnRead:new Map([[managed.id,async()=>{reading.resolve();await release.promise}]])});
 const journal=new OperationJournal(join(dir,'journal.sqlite'));
 const official=new OfficialClient(config(dir,server.port),journal);
 const failures:unknown[]=[];const record=(error:unknown)=>failures.push(error);
 process.on('unhandledRejection',record);
 t.after(async()=>{process.off('unhandledRejection',record);release.resolve();await server.close();await rm(dir,{recursive:true,force:true})});
 const alerts:Attention[]=[];official.onAttention(event=>alerts.push(event));
 await official.connect();
 server.send(requestEvent(managed));
 await reading.promise;
 await official.close();journal.close();
 release.resolve();
 await sleep(300);
 assert.deepEqual(failures,[]);
 assert.deepEqual(alerts,[]);
});
