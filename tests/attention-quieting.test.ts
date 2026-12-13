import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentSnapshotPayloadSchema,type AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {isLiveBot,quietCandidate,shouldQuiet,turnStarterFrom,type AttentionKind,type QuietReads,type TurnStarter} from '../src/attention-quieting.ts';

const now=Date.parse('2026-01-02T00:00:00Z');
function agent(id:string,fields:{labels?:Record<string,string>;workspaceId?:string;archivedAt?:string;lastUserMessageAt?:string|null}={}):AgentSnapshotPayload{
 return AgentSnapshotPayloadSchema.parse({id,provider:'claude',cwd:'/synthetic/project',model:null,createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z',
  lastUserMessageAt:fields.lastUserMessageAt===undefined?'2026-01-01T23:00:00Z':fields.lastUserMessageAt,status:'idle',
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

test('ordinary conversations are not candidates and cost no reads',async()=>{
 const plain=agent('synthetic-plain'),source=reads([],byBot);
 assert.equal(quietCandidate(plain),false);
 for(const kind of kinds)assert.equal(await shouldQuiet(plain,kind,source,now),false);
 assert.equal(source.calls,0);
 assert.equal(quietCandidate(agent('synthetic-released',{labels:{'moremote.supervisor':' ','moremote.bot':''}})),false,'empty labels read as absent');
});

test('a delegated child alerts only when the sidebar lists it as a workspace root',async()=>{
 const parent=agent('synthetic-parent',{workspaceId:'w1'}),unplaced=agent('synthetic-unplaced');
 const child=(workspaceId?:string,parentId='synthetic-parent')=>agent('synthetic-child',{labels:{'paseo.parent-agent-id':parentId},...(workspaceId?{workspaceId}:{})});
 for(const kind of kinds){
  assert.equal(await shouldQuiet(child('w1'),kind,reads([parent],null),now),true,'same workspace as its parent');
  assert.equal(await shouldQuiet(child(),kind,reads([parent],null),now),true,'own workspace unknown');
  assert.equal(await shouldQuiet(child('w2','synthetic-unplaced'),kind,reads([unplaced],null),now),true,'parent workspace unknown');
  assert.equal(await shouldQuiet(child('w2','synthetic-missing'),kind,reads([],null),now),true,'parent not on this host');
  assert.equal(await shouldQuiet(child('w2'),kind,reads([parent],null),now),false,'a different known workspace is a root');
 }
 const failing:QuietReads={async agent(){throw Error('READ_FAILED')},async turnStarter(){return null}};
 assert.equal(await shouldQuiet(child('w1'),'finished',failing,now),false,'a failed read never quiets');
});

test('a turn started by the managing live Bot is silent for every kind',async()=>{
 for(const kind of kinds){
  assert.equal(await shouldQuiet(managed,kind,reads([bot],byBot),now),true,kind);
  assert.equal(await shouldQuiet(managed,kind,reads([bot],byUser),now),false,'the user started it');
  assert.equal(await shouldQuiet(managed,kind,reads([bot],{turnId:'t1',by:'agent',senderId:'synthetic-other'}),now),false,'another agent started it');
  assert.equal(await shouldQuiet(managed,kind,reads([bot],null),now),false,'no evidence');
  assert.equal(await shouldQuiet(managed,kind,reads([bot],Error('TIMELINE_FAILED')),now),false,'timeline read failed');
 }
});

test('a managing Bot that is not live does not quiet anything',async()=>{
 const dormant=agent('synthetic-bot',{labels:{'moremote.bot':'1'},lastUserMessageAt:'2025-12-31T00:00:00Z'});
 const archived=agent('synthetic-bot',{labels:{'moremote.bot':'1'},archivedAt:'2026-01-01T12:00:00Z'});
 const stopped=agent('synthetic-bot',{labels:{'moremote.bot':''}});
 for(const [name,state] of [['dormant',dormant],['archived',archived],['stopped',stopped]] as const)
  assert.equal(await shouldQuiet(managed,'question',reads([state],byBot),now),false,name);
 assert.equal(await shouldQuiet(managed,'question',reads([],byBot),now),false,'unknown Bot');
 // Liveness is judged after the reads: the window can close while they run.
 const edge=agent('synthetic-bot',{labels:{'moremote.bot':'1'},lastUserMessageAt:'2026-01-01T00:00:00Z'});
 let clock=now;const slow=reads([edge],byBot);const turnStarter=slow.turnStarter;
 slow.turnStarter=async()=>{clock=now+1;return turnStarter()};
 assert.equal(await shouldQuiet(managed,'question',slow,()=>clock),false,'the Bot went dormant during the reads');
 assert.equal(await shouldQuiet(managed,'question',reads([edge],byBot),()=>now),true);
});

test('a live Bot wake is silent except for its questions and permissions',async()=>{
 const wake:TurnStarter={turnId:'t2',by:'agent',senderId:'synthetic-bot'};
 assert.equal(await shouldQuiet(bot,'finished',reads([],wake),now),true);
 assert.equal(await shouldQuiet(bot,'error',reads([],wake),now),true);
 assert.equal(await shouldQuiet(bot,'question',reads([],wake),now),false,'the escalation channel');
 assert.equal(await shouldQuiet(bot,'permission',reads([],wake),now),false);
 for(const kind of kinds)assert.equal(await shouldQuiet(bot,kind,reads([],byUser),now),false,'the user talks to the Bot');
 const asleep=agent('synthetic-bot',{labels:{'moremote.bot':'1'},lastUserMessageAt:'2025-12-31T00:00:00Z'});
 assert.equal(await shouldQuiet(asleep,'finished',reads([],wake),now),false,'a dormant Bot is not live');
});

test('Bot liveness follows its dormancy window',()=>{
 assert.equal(isLiveBot(bot,now),true);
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
 const page=[user('t3'),work('t3')];
 assert.equal(turnStarterFrom(page,{wholeTurn:false,hasOlder:true}),null);
 assert.deepEqual(turnStarterFrom(page,{wholeTurn:false,hasOlder:false}),{turnId:'t3',by:'user'});
 assert.deepEqual(turnStarterFrom([fromAgent('t3','synthetic-bot'),work('t3')],{wholeTurn:true,hasOlder:true}),{turnId:'t3',by:'agent',senderId:'synthetic-bot'});
});

test('a Bot on a linked host quiets only through the link, and only for turns from that host',async()=>{
 const far=agent('synthetic-bot',{labels:{'moremote.bot':'1'}});
 const remoteManaged=agent('synthetic-managed',{labels:{'moremote.supervisor':'synthetic-bot','moremote.supervisor-server':'srv_far'}});
 const fromFar:TurnStarter={turnId:'t1',by:'agent',senderId:'synthetic-bot',senderServerId:'srv_far'};
 const linked=(found:AgentSnapshotPayload|null|Error)=>({...reads([],fromFar),
  async linkedAgent(serverId:string,id:string){if(found instanceof Error)throw found;return serverId==='srv_far'&&found?.id===id?found:null}});
 for(const kind of kinds){
  assert.equal(await shouldQuiet(remoteManaged,kind,linked(far),now),true,kind);
  assert.equal(await shouldQuiet(remoteManaged,kind,reads([far],fromFar),now),false,'no link to read through');
  assert.equal(await shouldQuiet(remoteManaged,kind,linked(Error('LINKED_HOST_TIMEOUT')),now),false,'the linked host did not answer');
  assert.equal(await shouldQuiet(remoteManaged,kind,linked(null),now),false,'the Bot is not on that host');
  assert.equal(await shouldQuiet(remoteManaged,kind,{...linked(far),async turnStarter(){return byBot}},now),false,'the turn names no host');
  const dormant=agent('synthetic-bot',{labels:{'moremote.bot':'1'},lastUserMessageAt:'2025-12-31T00:00:00Z'});
  assert.equal(await shouldQuiet(remoteManaged,kind,linked(dormant),now),false,'a dormant Bot does not quiet');
 }
});

test('the turn starter keeps the sender host the daemon recorded',()=>{
 const entries=[{turnId:'t1',item:{type:'tool_call',agentMessage:{sender:{id:'synthetic-bot',serverId:'srv_far'}}}}];
 assert.deepEqual(turnStarterFrom(entries,{wholeTurn:true,hasOlder:false}),{turnId:'t1',by:'agent',senderId:'synthetic-bot',senderServerId:'srv_far'});
});
