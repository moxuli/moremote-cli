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

const base=Date.now();
const iso=(offset:number)=>new Date(base+offset).toISOString();
function snapshot(id:string,fields:Record<string,unknown>={}):AgentSnapshotPayload{
 return AgentSnapshotPayloadSchema.parse({id,provider:'claude',cwd:'/synthetic/project',model:null,createdAt:iso(-7200_000),updatedAt:iso(0),lastUserMessageAt:iso(-3600_000),status:'idle',
  capabilities:{supportsStreaming:true,supportsSessionPersistence:true,supportsDynamicModes:false,supportsMcpServers:false,supportsReasoningStream:false,supportsToolInvocations:true},
  currentModeId:null,availableModes:[],pendingPermissions:[],persistence:null,title:id,labels:{},...fields});
}
const finished=(id:string,labels:Record<string,string>,fields:Record<string,unknown>={})=>snapshot(id,{labels,requiresAttention:true,attentionReason:'finished',attentionTimestamp:iso(-10),activeTurn:null,...fields});
const asking=(id:string,labels:Record<string,string>)=>snapshot(id,{labels,status:'running',activeTurn:{turnId:'t2',startedAt:iso(-60_000)},
 pendingPermissions:[{id:'request-'+id,provider:'claude',name:'AskUserQuestion',kind:'question',input:{questions:[{question:'Which color?',options:[{label:'Red'},{label:'Blue'}]}]}}]});

const entry=(seq:number,turnId:string,item:Record<string,unknown>)=>AgentTimelineEntryPayloadSchema.parse({provider:'claude',turnId,item,timestamp:iso(-1000+seq),seqStart:seq,seqEnd:seq,sourceSeqRanges:[{startSeq:seq,endSeq:seq}],collapsed:[]});
const userTurn=[entry(1,'t1',{type:'user_message',text:'synthetic'}),entry(2,'t1',{type:'assistant_message',text:'done'})];
const agentTurn=(sender:string)=>[entry(3,'t2',{type:'tool_call',name:'agent_message',callId:'c3',status:'completed',detail:{type:'unknown',input:null,output:null},error:null,
 agentMessage:{event:'message',text:'synthetic',sender:{id:sender,title:'Synthetic Bot'}}}),entry(4,'t2',{type:'assistant_message',text:'done'})];

const bot=snapshot('synthetic-bot',{labels:{'moremote.bot':'1'}});
const parent=snapshot('synthetic-parent',{workspaceId:'w1'});
const agents=new Map<string,AgentSnapshotPayload>();
const timelines=new Map<string,ReturnType<typeof entry>[]>();
function add(agent:AgentSnapshotPayload,timeline=userTurn){agents.set(agent.id,agent);timelines.set(agent.id,timeline)}
add(bot);add(parent);
add(finished('managed-by-bot',{'moremote.supervisor':bot.id}),[...userTurn,...agentTurn(bot.id)]);
add(finished('managed-by-user',{'moremote.supervisor':bot.id}),[...agentTurn(bot.id),...userTurn.map(row=>({...row,seqStart:row.seqStart+4,seqEnd:row.seqEnd+4,turnId:'t3'}))]);
add(finished('plain',{}),[...userTurn,...agentTurn(bot.id)]);
add(finished('hidden-child',{'paseo.parent-agent-id':parent.id},{workspaceId:'w1'}));
add(finished('bot-wake-finished',{'moremote.bot':'1'}),[...userTurn,...agentTurn('bot-wake-finished')]);
add(asking('managed-question',{'moremote.supervisor':bot.id}),[...userTurn,...agentTurn(bot.id)]);
add(asking('bot-wake-question',{'moremote.bot':'1'}),[...userTurn,...agentTurn('bot-wake-question')]);
const ownerTurn=(turnId:string,from:number)=>userTurn.map(row=>({...row,seqStart:row.seqStart+from,seqEnd:row.seqEnd+from,turnId}));
// The daemon resolves titles too: a missing supervisor ID can match another live Bot's title.
const aliases=new Map([['synthetic-gone-bot',snapshot('synthetic-other-bot',{labels:{'moremote.bot':'1'},title:'synthetic-gone-bot'})]]);
add(finished('managed-by-gone',{'moremote.supervisor':'synthetic-gone-bot'}),[...userTurn,...agentTurn('synthetic-gone-bot')]);
// The owner answers before the turn read; a newer snapshot clears the alert meanwhile.
add(finished('cleared-later',{'moremote.supervisor':bot.id}),[...agentTurn(bot.id),...ownerTurn('t3',4)]);
// The owner starts a new turn between the completion and the turn read.
add(finished('switched-turn',{'moremote.supervisor':bot.id}),[...userTurn,...agentTurn(bot.id)]);

test('real SDK wire: hidden children and Bot-driven turns stay silent; everything else alerts',{timeout:30000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),'moremote-quiet-'));
 const server=new WebSocketServer({host:'127.0.0.1',port:0});
 const timelineRequests:any[]=[];
 let inflight=0,maxInflight=0;
 const beforeTurnRead=new Map<string,()=>Promise<void>>([
  ['cleared-later',async()=>{agents.set('cleared-later',snapshot('cleared-later',{labels:{'moremote.supervisor':bot.id}}));await official.current('cleared-later')}],
  ['switched-turn',async()=>{agents.set('switched-turn',snapshot('switched-turn',{labels:{'moremote.supervisor':bot.id},status:'running',activeTurn:{turnId:'t3',startedAt:iso(0)}}));
   timelines.set('switched-turn',[...timelines.get('switched-turn')!,...ownerTurn('t3',4)])}],
 ]);
 server.on('connection',socket=>{
  const reply=(message:unknown)=>socket.send(JSON.stringify(wrapSessionMessage(SessionOutboundMessageSchema.parse(message))));
  socket.on('message',data=>{
   const frame=JSON.parse(data.toString());
   if(frame.type==='hello')reply({type:'status',payload:{status:'server_info',serverId:'synthetic-daemon',hostname:'Synthetic host',version:'0.15.3',features:{explicitEventSubscriptions:true,wholeTurnTimeline:true}}});
   else if(frame.type==='ping')socket.send(JSON.stringify({type:'pong'}));
   else if(frame.type==='session'){
    const m=frame.message;
    if(m.type==='session.events.set_subscription.request')reply({type:'session.events.set_subscription.response',payload:{requestId:m.requestId,subscriptionId:'synthetic-subscription'}});
    else if(m.type==='fetch_agent_request')reply({type:'fetch_agent_response',payload:{requestId:m.requestId,agent:agents.get(m.agentId)??aliases.get(m.agentId)??null,project:null,error:null}});
    else if(m.type==='fetch_agent_timeline_request')void (async()=>{
     timelineRequests.push(m);maxInflight=Math.max(maxInflight,++inflight);
     await sleep(40);
     if(m.wholeTurns)await beforeTurnRead.get(m.agentId)?.();
     inflight--;
     const entries=timelines.get(m.agentId)??[];
     reply({type:'fetch_agent_timeline_response',payload:{requestId:m.requestId,agentId:m.agentId,agent:agents.get(m.agentId)??null,direction:'tail',projection:'canonical',epoch:'synthetic-epoch',reset:false,staleCursor:false,gap:false,
      window:{minSeq:1,maxSeq:entries.length,nextSeq:entries.length+1},startCursor:null,endCursor:null,hasOlder:false,hasNewer:false,entries,error:null}});
    })();
    else if(m.type==='subscription.release.request')reply({type:'subscription.release.response',payload:{requestId:m.requestId,subscriptionId:m.subscriptionId}});
   }
  });
 });
 await once(server,'listening');
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const official=new OfficialClient({version:1,clientId:'moremote-cli-quiet-test',target:'tcp://127.0.0.1:'+address.port+'?password=synthetic-wire',paseoHome:dir,allowLoopbackHttp:true,cloudEnabled:false,pairs:[]});
 t.after(async()=>{for(const socket of server.clients)socket.terminate();await new Promise(resolve=>server.close(resolve));await official.sdk.close().catch(()=>{});await rm(dir,{recursive:true,force:true})});
 const alerts:Attention[]=[];official.onAttention(event=>alerts.push(event));
 await official.connect();
 const send=(message:unknown)=>{for(const socket of server.clients)socket.send(JSON.stringify(wrapSessionMessage(SessionOutboundMessageSchema.parse(message))))};
 for(const id of ['managed-by-bot','managed-by-user','plain','hidden-child','bot-wake-finished','managed-by-gone','cleared-later','switched-turn'])
  send({type:'agent_attention_required',payload:{subscriptionId:'synthetic-subscription',agentId:id,reason:'finished',timestamp:iso(0),shouldNotify:false}});
 for(const id of ['managed-question','bot-wake-question'])
  send({type:'agent_permission_request',payload:{subscriptionId:'synthetic-subscription',agentId:id,request:agents.get(id)!.pendingPermissions[0]}});
 for(let i=0;i<40&&alerts.length<4;i++)await sleep(100);
 await sleep(800);
 assert.deepEqual(alerts.map(alert=>alert.agentId+':'+alert.kind).sort(),
  ['bot-wake-question:question','managed-by-gone:finished','managed-by-user:finished','plain:finished'],
  'only user-started turns, the unlabelled conversation, a Bot that is not the exact supervisor and the Bot escalation alert');
 assert.ok(maxInflight<=2,'turn reads share the two preview slots: '+maxInflight);
 // The owner starts a turn while the Bot's question is still pending; it stays the Bot's.
 const question=agents.get('managed-question')!;
 agents.set('managed-question',snapshot('managed-question',{labels:question.labels,status:'running',activeTurn:{turnId:'t3',startedAt:iso(0)},pendingPermissions:question.pendingPermissions}));
 timelines.set('managed-question',[...timelines.get('managed-question')!,...ownerTurn('t3',4)]);
 send({type:'agent_permission_request',payload:{subscriptionId:'synthetic-subscription',agentId:'managed-question',request:question.pendingPermissions[0]}});
 await sleep(600);
 assert.ok(!alerts.some(alert=>alert.agentId==='managed-question'),'a pending request keeps the turn it was first seen in');
 assert.ok(timelineRequests.some(m=>m.wholeTurns===true&&m.limit===1&&m.projection==='canonical'),'reads one whole turn when the daemon pages by turn');
 assert.ok(!timelineRequests.some(m=>m.agentId==='plain'&&m.wholeTurns),'an unlabelled conversation pays no turn read');
});
