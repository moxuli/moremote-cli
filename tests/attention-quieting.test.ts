import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentSnapshotPayloadSchema,type AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {classify,isLiveBot,quietCandidate,turnStarterFrom,type AttentionKind,type QuietReads,type TurnStarter,type Verdict} from '../src/attention-quieting.ts';

const now=Date.parse('2026-01-02T00:00:00Z');
function agent(id:string,fields:{labels?:Record<string,string>;workspaceId?:string;archivedAt?:string;lastUserMessageAt?:string|null;status?:string}={}):AgentSnapshotPayload{
 return AgentSnapshotPayloadSchema.parse({id,provider:'claude',cwd:'/synthetic/project',model:null,createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z',
  lastUserMessageAt:fields.lastUserMessageAt===undefined?'2026-01-01T23:00:00Z':fields.lastUserMessageAt,status:fields.status??'idle',
  capabilities:{supportsStreaming:true,supportsSessionPersistence:true,supportsDynamicModes:false,supportsMcpServers:false,supportsReasoningStream:false,supportsToolInvocations:true},
  currentModeId:null,availableModes:[],pendingPermissions:[],persistence:null,title:id,labels:fields.labels??{},
  ...(fields.workspaceId?{workspaceId:fields.workspaceId}:{}),...(fields.archivedAt?{archivedAt:fields.archivedAt}:{})});
}
const bot=agent('synthetic-bot',{labels:{'moremote.bot':'1'}});
const managed=agent('synthetic-managed',{labels:{'moremote.supervisor':'synthetic-bot'}});
const kinds:AttentionKind[]=['finished','error','question','permission'];

function reads(agents:AgentSnapshotPayload[],starter:TurnStarter|null|Error):QuietReads&{calls:number}{
 const state={calls:0,
  async agent(id:string){state.calls++;return agents.find(candidate=>candidate.id===id)??null},
  async turnStarter(){state.calls++;if(starter instanceof Error)throw starter;return starter}};
 return state;
}
const byBot:TurnStarter={turnId:'t1',by:'agent',senderId:'synthetic-bot'};
const byUser:TurnStarter={turnId:'t1',by:'user'};

const DELIVER:Verdict={action:'deliver'},DROP:Verdict={action:'drop'};
const defer=(id='synthetic-bot',serverId?:string):Verdict=>({action:'defer',bot:{id,...(serverId?{serverId}:{})}});
const blockers:AttentionKind[]=['question','permission','error'];
const parent=agent('synthetic-parent',{workspaceId:'w1'});
const helper=agent('synthetic-helper',{labels:{'paseo.parent-agent-id':'synthetic-bot'}});
const byOther:TurnStarter={turnId:'t1',by:'agent',senderId:'synthetic-other'};
async function cells(target:AgentSnapshotPayload,source:()=>QuietReads,expected:Record<AttentionKind,Verdict>,message:string){
 for(const kind of kinds)assert.deepEqual(await classify(target,kind,source(),now),expected[kind],message+': '+kind);
}
const row=(finished:Verdict,blocker:Verdict)=>({finished,question:blocker,permission:blocker,error:blocker});

test('ordinary conversations and Bots are not candidates and cost no reads',async()=>{
 const plain=agent('synthetic-plain'),source=reads([],byBot);
 assert.equal(quietCandidate(plain),false);
 assert.equal(quietCandidate(bot),false,'a Bot alerts for everything in its own conversation');
 for(const kind of kinds){assert.deepEqual(await classify(plain,kind,source,now),DELIVER);assert.deepEqual(await classify(bot,kind,source,now),DELIVER)}
 assert.equal(source.calls,0);
 assert.equal(quietCandidate(agent('synthetic-released',{labels:{'moremote.supervisor':' ','moremote.bot':''}})),false,'empty labels read as absent');
});

test('cell: managed conversation, Bot-started turn: completion dropped, blockers deferred',async()=>{
 await cells(managed,()=>reads([bot],byBot),row(DROP,defer()),'managed by a live Bot');
});

test('cell: Bot helper, Bot-started turn: completion dropped, blockers deferred',async()=>{
 await cells(helper,()=>reads([bot],byBot),row(DROP,defer()),'hidden helper of a live Bot');
});

test('cell: managed conversation or helper, user-started turn: everything alerts',async()=>{
 await cells(managed,()=>reads([bot],byUser),row(DELIVER,DELIVER),'managed');
 await cells(helper,()=>reads([bot],byUser),row(DELIVER,DELIVER),'helper');
});

test("cell: the Bot's own wake turn alerts for everything, its completion is the summary",async()=>{
 await cells(bot,()=>reads([],{turnId:'t2',by:'agent',senderId:bot.id}),row(DELIVER,DELIVER),'wake');
 const managedBot=agent('synthetic-bot',{labels:{'moremote.bot':'1','moremote.supervisor':'synthetic-bot'}});
 await cells(managedBot,()=>reads([managedBot],{turnId:'t2',by:'agent',senderId:bot.id}),row(DELIVER,DELIVER),'a Bot naming itself as supervisor');
});

test("cell: the Bot's own conversation, user-started turn: everything alerts",async()=>{
 await cells(bot,()=>reads([],byUser),row(DELIVER,DELIVER),'user talks to the Bot');
});

test('cell: a child whose parent is not a Bot never alerts, in any workspace',async()=>{
 const unplaced=agent('synthetic-unplaced');
 const child=(workspaceId?:string,parentId='synthetic-parent')=>agent('synthetic-child',{labels:{'paseo.parent-agent-id':parentId},...(workspaceId?{workspaceId}:{})});
 await cells(child('w1'),()=>reads([parent],byUser),row(DROP,DROP),'same workspace as its parent');
 await cells(child(),()=>reads([parent],null),row(DROP,DROP),'own workspace unknown');
 await cells(child('w2','synthetic-unplaced'),()=>reads([unplaced],null),row(DROP,DROP),'parent workspace unknown');
 await cells(child('w2','synthetic-missing'),()=>reads([],null),row(DROP,DROP),'parent not on this host');
 await cells(child('w2'),()=>reads([parent],null),row(DROP,DROP),'its own workspace: listed, still quiet (decision 0005)');
 await cells(child('w2'),()=>reads([parent],byUser),row(DROP,DROP),'its own workspace, owner-started turn');
 const failing:QuietReads={async agent(){throw Error('READ_FAILED')},async turnStarter(){return null}};
 assert.deepEqual(await classify(child('w1'),'finished',failing,now),DELIVER,'a failed read never holds back');
});

test('cell: no evidence alerts as before',async()=>{
 for(const [name,starter] of [['no turn evidence',null],['timeline read failed',Error('TIMELINE_FAILED')],['another agent started it',byOther]] as const){
  await cells(managed,()=>reads([bot],starter),row(DELIVER,DELIVER),'managed: '+name);
  // A hidden helper's completion stays the Bot's to report; its blockers reach the owner now.
  await cells(helper,()=>reads([bot],starter),row(starter instanceof Error?DELIVER:DROP,DELIVER),'helper: '+name);
 }
 await cells(managed,()=>reads([],byBot),row(DELIVER,DELIVER),'managing Bot unknown');
});

test('cell: a Bot that is not live holds nothing back',async()=>{
 const states={
  dormant:agent('synthetic-bot',{labels:{'moremote.bot':'1'},lastUserMessageAt:'2025-12-31T00:00:00Z'}),
  archived:agent('synthetic-bot',{labels:{'moremote.bot':'1'},archivedAt:'2026-01-01T12:00:00Z'}),
  failed:agent('synthetic-bot',{labels:{'moremote.bot':'1'},status:'error'}),
 };
 for(const [name,state] of Object.entries(states)){
  await cells(managed,()=>reads([state],byBot),row(DELIVER,DELIVER),'managed, '+name);
  await cells(helper,()=>reads([state],byBot),row(DROP,DELIVER),'helper, '+name);
 }
 const stopped=agent('synthetic-bot',{labels:{'moremote.bot':''}});
 await cells(managed,()=>reads([stopped],byBot),row(DELIVER,DELIVER),'label removed');
 await cells(helper,()=>reads([stopped],byBot),row(DROP,DROP),'a parent without the Bot label is an ordinary parent');
 // Liveness is judged after the reads: the window can close while they run.
 const edge=agent('synthetic-bot',{labels:{'moremote.bot':'1'},lastUserMessageAt:'2026-01-01T00:00:00Z'});
 let clock=now;const slow=reads([edge],byBot);const turnStarter=slow.turnStarter;
 slow.turnStarter=async()=>{clock=now+1;return turnStarter()};
 assert.deepEqual(await classify(managed,'question',slow,()=>clock),DELIVER,'the Bot went dormant during the reads');
 assert.deepEqual(await classify(managed,'question',reads([edge],byBot),()=>now),defer());
});

test('Bot liveness follows its dormancy window and error state',()=>{
 assert.equal(isLiveBot(bot,now),true);
 assert.equal(isLiveBot(agent('b',{labels:{'moremote.bot':'1'},status:'error'}),now),false,'a Bot in error has no working watcher');
 assert.equal(isLiveBot(agent('b',{labels:{'moremote.bot':'1'},status:'running'}),now),true,'a busy Bot is still live');
 assert.equal(isLiveBot(agent('b',{labels:{'moremote.bot':'1'},lastUserMessageAt:'2026-01-01T00:00:00Z'}),now),true,'exactly 24 hours');
 assert.equal(isLiveBot(agent('b',{labels:{'moremote.bot':'1'},lastUserMessageAt:'2025-12-31T23:59:59Z'}),now),false);
 assert.equal(isLiveBot(agent('b',{labels:{'moremote.bot':'1','moremote.bot-dormancy-hours':'48'},lastUserMessageAt:'2025-12-31T01:00:00Z'}),now),true);
 assert.equal(isLiveBot(agent('b',{labels:{'moremote.bot':'1','moremote.bot-dormancy-hours':'-3'},lastUserMessageAt:'2025-12-31T01:00:00Z'}),now),false,'invalid window falls back to 24 hours');
 const silent=agent('b',{labels:{'moremote.bot':'1'},lastUserMessageAt:null});
 assert.equal(isLiveBot(silent,now),true,'measured from creation, 24 hours ago');
 assert.equal(isLiveBot(silent,now+1),false);
 assert.equal(isLiveBot(agent('b'),now),false,'not a Bot');
});

const user=(turnId?:string)=>({...(turnId?{turnId}:{}),item:{type:'user_message',text:'synthetic'}});
const fromAgent=(turnId:string,sender:string)=>({turnId,item:{type:'tool_call',name:'agent_message',callId:'c',status:'completed',detail:{type:'unknown',input:null,output:null},error:null,
 agentMessage:{event:'message',text:'synthetic',sender:{id:sender,title:'Synthetic'}}}});
const work=(turnId?:string)=>({...(turnId?{turnId}:{}),item:{type:'assistant_message',text:'synthetic'}});

test('the first entry of a turn tells who started it',()=>{
 const entries=[user('t1'),work('t1'),work(),fromAgent('t2','synthetic-bot'),work('t2')];
 assert.deepEqual(turnStarterFrom(entries,{wholeTurn:false,hasOlder:false}),{turnId:'t2',by:'agent',senderId:'synthetic-bot'},'latest turn');
 assert.deepEqual(turnStarterFrom(entries,{turnId:'t1',wholeTurn:false,hasOlder:false}),{turnId:'t1',by:'user'},'explicit turn');
 assert.equal(turnStarterFrom(entries,{turnId:'t9',wholeTurn:false,hasOlder:false}),null,'turn not in the page');
 assert.equal(turnStarterFrom([work('t1'),work('t1')],{wholeTurn:false,hasOlder:false}),null,'neither a user nor an agent message');
 assert.equal(turnStarterFrom([work(),work()],{wholeTurn:false,hasOlder:false}),null,'no turn IDs');
 assert.equal(turnStarterFrom([fromAgent('t1','synthetic-bot'),work('t1'),user(),work()],{wholeTurn:false,hasOlder:false}),null,'an untagged newer turn is unknown, not the older tagged one');
 assert.equal(turnStarterFrom([fromAgent('t1','')],{wholeTurn:true,hasOlder:true}),null,'no sender');
});

test('an item page may have cut the turn; a whole-turn page starts at it',()=>{
 const page=[fromAgent('t3','synthetic-bot'),work('t3')];
 assert.equal(turnStarterFrom(page,{wholeTurn:false,hasOlder:true}),null,'the Bot message may not be the first');
 assert.deepEqual(turnStarterFrom(page,{wholeTurn:false,hasOlder:false}),{turnId:'t3',by:'agent',senderId:'synthetic-bot'});
 assert.deepEqual(turnStarterFrom([user('t3'),work('t3')],{wholeTurn:false,hasOlder:true}),{turnId:'t3',by:'user'},'any user message is evidence');
 assert.deepEqual(turnStarterFrom([fromAgent('t3','synthetic-bot'),work('t3')],{wholeTurn:true,hasOlder:true}),{turnId:'t3',by:'agent',senderId:'synthetic-bot'});
});

test('a Bot on a linked host defers only through the link, and only for turns from that host',async()=>{
 const far=agent('synthetic-bot',{labels:{'moremote.bot':'1'}});
 const remoteManaged=agent('synthetic-managed',{labels:{'moremote.supervisor':'synthetic-bot','moremote.supervisor-server':'srv_far'}});
 const fromFar:TurnStarter={turnId:'t1',by:'agent',senderId:'synthetic-bot',senderServerId:'srv_far'};
 const linked=(found:AgentSnapshotPayload|null|Error)=>()=>({...reads([],fromFar),
  async linkedAgent(serverId:string,id:string){if(found instanceof Error)throw found;return serverId==='srv_far'&&found?.id===id?found:null}});
 await cells(remoteManaged,linked(far),row(DROP,defer('synthetic-bot','srv_far')),'live Bot through the link');
 await cells(remoteManaged,()=>reads([far],fromFar),row(DELIVER,DELIVER),'no link to read through');
 await cells(remoteManaged,linked(Error('LINKED_HOST_TIMEOUT')),row(DELIVER,DELIVER),'the linked host did not answer');
 await cells(remoteManaged,linked(null),row(DELIVER,DELIVER),'the Bot is not on that host');
 await cells(remoteManaged,()=>({...linked(far)(),async turnStarter(){return byBot}}),row(DELIVER,DELIVER),'the turn names no host');
 const failed=agent('synthetic-bot',{labels:{'moremote.bot':'1'},status:'error'});
 await cells(remoteManaged,linked(failed),row(DELIVER,DELIVER),'a remote Bot in error');
});

test('a user message anywhere in the turn makes it the user\'s',()=>{
 const steered=[fromAgent('t1','synthetic-bot'),work('t1'),user('t1'),work('t1')];
 assert.deepEqual(turnStarterFrom(steered,{wholeTurn:true,hasOlder:true}),{turnId:'t1',by:'user'},'steered after the Bot started it');
 assert.deepEqual(turnStarterFrom(steered,{wholeTurn:false,hasOlder:false}),{turnId:'t1',by:'user'});
 assert.deepEqual(turnStarterFrom([work('t1'),user('t1'),work('t1')],{wholeTurn:false,hasOlder:true}),{turnId:'t1',by:'user'},'a cut page still shows the owner spoke');
 assert.deepEqual(turnStarterFrom([user('t0'),fromAgent('t1','synthetic-bot'),work('t1')],{wholeTurn:false,hasOlder:false}),{turnId:'t1',by:'agent',senderId:'synthetic-bot'},'an earlier turn does not count');
});

test('the turn starter keeps the sender host the daemon recorded',()=>{
 const entries=[{turnId:'t1',item:{type:'tool_call',agentMessage:{sender:{id:'synthetic-bot',serverId:'srv_far'}}}}];
 assert.deepEqual(turnStarterFrom(entries,{wholeTurn:true,hasOlder:false}),{turnId:'t1',by:'agent',senderId:'synthetic-bot',senderServerId:'srv_far'});
});
