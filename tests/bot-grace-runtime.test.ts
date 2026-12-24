import {setTimeout as sleep} from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn,type ChildProcess} from 'node:child_process';
import {createServer,type IncomingMessage} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {WebSocketServer} from 'ws';
import {AgentSnapshotPayloadSchema,AgentTimelineEntryPayloadSchema,wrapSessionMessage,type AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {saveConfig} from '../src/config.ts';
import {OperationJournal} from '../src/journal.ts';
import {openEnvelope,type Envelope} from '../src/crypto.ts';
import {requestControl} from '../src/control.ts';
import {BOT_GRACE_MS} from '../src/attention-quieting.ts';

// The actual runtime against a synthetic daemon and relay. Only the runtime's Date moves
// (over IPC); its 3 s poll cadence is real, so each step waits for real cycles.
const pairId='11111111-1111-4111-8111-111111111111',rootKey=Buffer.alloc(32,7);
const MINUTE=60_000,CYCLE=3400;
// A hang limit, not an expectation: on a loaded machine the process alone can take 17 s to start.
async function until(predicate:()=>boolean|Promise<boolean>,message:string,ms=60000){const end=performance.now()+ms;while(performance.now()<end){if(await predicate())return;await sleep(50)}throw Error(message)}
async function body(req:IncomingMessage){let value='';for await(const chunk of req)value+=chunk;return value?JSON.parse(value):null}
const iso=(offset:number)=>new Date(Date.now()+offset).toISOString();
function snapshot(id:string,fields:Record<string,unknown>={}):AgentSnapshotPayload{
 return AgentSnapshotPayloadSchema.parse({id,provider:'claude',cwd:'/synthetic/project',model:null,createdAt:iso(-7200_000),updatedAt:iso(0),lastUserMessageAt:iso(-3600_000),status:'idle',
  capabilities:{supportsStreaming:true,supportsSessionPersistence:true,supportsDynamicModes:false,supportsMcpServers:false,supportsReasoningStream:false,supportsToolInvocations:true},
  currentModeId:null,availableModes:[],pendingPermissions:[],persistence:null,title:id,labels:{},...fields});
}
const question=(id:string)=>({id,provider:'claude',name:'AskUserQuestion',kind:'question',input:{questions:[{question:'Which color?',options:[{label:'Red'},{label:'Blue'}]}]}});
const entry=(seq:number,item:Record<string,unknown>)=>AgentTimelineEntryPayloadSchema.parse({provider:'claude',turnId:'t2',item,timestamp:iso(-1000+seq),seqStart:seq,seqEnd:seq,sourceSeqRanges:[{startSeq:seq,endSeq:seq}],collapsed:[]});
const botTurn=[entry(1,{type:'tool_call',name:'agent_message',callId:'c1',status:'completed',detail:{type:'unknown',input:null,output:null},error:null,
 agentMessage:{event:'message',text:'synthetic',sender:{id:'synthetic-bot',title:'Synthetic Bot'}}})];

async function fixture(options:{botEscalated?:boolean}={}){
 const root=await mkdtemp(join(process.platform==='win32'?tmpdir():'/tmp','mrg-')),dir=join(root,'c');
 let bot=snapshot('synthetic-bot',{labels:{'moremote.bot':'1'},...(options.botEscalated?{status:'running',activeTurn:{turnId:'b1',startedAt:iso(-1000)},pendingPermissions:[question('bot-question')]}:{})});
 let managed=snapshot('managed',{labels:{'moremote.supervisor':bot.id},status:'running',activeTurn:{turnId:'t2',startedAt:iso(-60_000)},pendingPermissions:[question('request-1')]});
 const agents=()=>[bot,managed];
 const pushes:{path:string;body:any}[]=[],resolves:string[]=[];let snapshots=0,turnReads=0;
 const relay=createServer(async(req,res)=>{const path=req.url||'';const value=await body(req);res.setHeader('Content-Type','application/json');
  if(path.endsWith('/resolve')){resolves.push(path);return res.end(JSON.stringify({ok:true}))}
  if(path.endsWith('/attention')){pushes.push({path,body:value});return res.end(JSON.stringify({ok:true}))}
  if(path.endsWith('/events')){pushes.push({path,body:value});return res.end(JSON.stringify({ok:true,attention:value.attention.map((n:{id:string})=>({id:n.id,accepted:true}))}))}
  if(path.endsWith('/live-activity'))return res.end(JSON.stringify({ok:true,liveActivity:null}));
  if(path.endsWith('/controls'))return res.end(JSON.stringify({ok:true,controls:[]}));
  if(path.endsWith('/commands'))return res.end(JSON.stringify({ok:true,commands:[],hasMore:false}));
  if(path.endsWith('/state'))return res.end(JSON.stringify({ok:true}));
  res.end(JSON.stringify({ok:true,pair:{state:'active',pendingClaim:null,activationProof:null}}));
 });relay.listen(0,'127.0.0.1');await once(relay,'listening');const relayAddress=relay.address();assert.ok(relayAddress&&typeof relayAddress!=='string');
 const daemon=new WebSocketServer({host:'127.0.0.1',port:0});await once(daemon,'listening');const daemonAddress=daemon.address();assert.ok(daemonAddress&&typeof daemonAddress!=='string');
 const project={projectKey:'project',projectName:'Synthetic project',checkout:{cwd:'/synthetic/project',isGit:true,currentBranch:null,remoteUrl:null,isPaseoOwnedWorktree:false}};
 const page={nextCursor:null,prevCursor:null,hasMore:false};
 daemon.on('connection',socket=>{const reply=(message:unknown)=>socket.send(JSON.stringify(wrapSessionMessage(message as Parameters<typeof wrapSessionMessage>[0])));socket.on('message',data=>{const f=JSON.parse(data.toString());
  if(f.type==='hello')reply({type:'status',payload:{status:'server_info',serverId:'d',hostname:'Synthetic',features:{explicitEventSubscriptions:true,wholeTurnTimeline:true}}});
  else if(f.type==='ping')socket.send(JSON.stringify({type:'pong'}));
  else if(f.type==='session'){const m=f.message;
   if(m.type==='session.events.set_subscription.request')reply({type:'session.events.set_subscription.response',payload:{requestId:m.requestId,subscriptionId:'s'}});
   else if(m.type==='fetch_workspaces_request')reply({type:'fetch_workspaces_response',payload:{requestId:m.requestId,subscriptionId:'workspaces',entries:[],pageInfo:page}});
   else if(m.type==='fetch_agents_request'){if(!m.subscribe)snapshots++;reply({type:'fetch_agents_response',payload:{requestId:m.requestId,...(m.subscribe?{subscriptionId:'agents'}:{}),entries:agents().map(agent=>({agent,project})),pageInfo:page}})}
   else if(m.type==='fetch_agent_request')reply({type:'fetch_agent_response',payload:{requestId:m.requestId,agent:agents().find(agent=>agent.id===m.agentId)??null,project:null,error:null}});
   else if(m.type==='fetch_agent_timeline_request'){const agent=agents().find(candidate=>candidate.id===m.agentId)??null;const entries=agent?.id==='managed'?botTurn:[];if(m.wholeTurns&&m.agentId==='managed')turnReads++;
    reply({type:'fetch_agent_timeline_response',payload:{requestId:m.requestId,agentId:m.agentId,agent,direction:'tail',projection:'canonical',epoch:'e',reset:false,staleCursor:false,gap:false,
     window:{minSeq:1,maxSeq:entries.length,nextSeq:entries.length+1},startCursor:null,endCursor:null,hasOlder:false,hasNewer:false,entries,error:null}})}
   else if(m.type==='subscription.release.request')reply({type:'subscription.release.response',payload:{requestId:m.requestId,subscriptionId:m.subscriptionId}});
  }})});
 const pair={pairId,rootKey:rootKey.toString('base64url'),hostToken:Buffer.alloc(32,8).toString('base64url'),active:true,daemonServerId:'d'};
 await saveConfig(dir,{version:1,clientId:'moremote-cli-grace-test',target:'tcp://127.0.0.1:'+daemonAddress.port+'?password=synthetic',paseoHome:join(root,'official'),daemonServerId:'d',apiOrigin:'http://127.0.0.1:'+relayAddress.port,allowLoopbackHttp:true,cloudEnabled:true,pairs:[pair]});
 let child:ChildProcess|undefined,exited:Promise<unknown>|undefined;
 const start=(offset=0)=>{child=spawn(process.execPath,['--import','tsx','--input-type=module','--eval',
  "import {runRuntime} from './src/runtime.ts';let offset=Number(process.argv[2]);const now=Date.now;Date.now=()=>now()+offset;process.on('message',m=>{if(m.type==='advance')offset+=m.ms});await runRuntime(process.argv[1]);process.disconnect();",dir,String(offset)],
  {cwd:fileURLToPath(new URL('..',import.meta.url)),stdio:['ignore','ignore','inherit','ipc']});exited=once(child,'exit')};
 const stop=async()=>{if(child&&child.exitCode===null&&child.signalCode===null){await requestControl(dir,'stop').catch(()=>{});await Promise.race([exited,sleep(4000)]);if(child.exitCode===null)child.kill('SIGKILL');await exited}};
 const close=async()=>{try{await stop()}finally{for(const socket of daemon.clients)socket.terminate();relay.closeAllConnections();await Promise.all([new Promise(r=>daemon.close(r)),new Promise(r=>relay.close(r))]);await rm(root,{recursive:true,force:true})}};
 /** Agent IDs of every alert the relay received, decrypted. */
 const alerted=async()=>{const ids:string[]=[];for(const push of pushes)for(const notice of push.path.endsWith('/events')?push.body.attention:[push.body]){
  const envelope=notice.envelope as Envelope;ids.push(((await openEnvelope(rootKey,envelope,envelope.issuedAt)) as {agentId:string}).agentId)}return ids};
 /** Classified once the runtime read the managed turn; queued within the next cycle. */
 const classified=async()=>{await until(()=>turnReads>0,'TURN_NOT_READ');await sleep(CYCLE)};
 /** Only once the runtime has stopped: the journal has one writer. */
 const deferred=(at:number)=>{const journal=new OperationJournal(join(dir,'journal.sqlite'));try{return journal.dueDeferrals(at).length}finally{journal.close()}};
 const answer=()=>{managed=snapshot('managed',{labels:managed.labels,status:'running',activeTurn:managed.activeTurn});
  for(const socket of daemon.clients)socket.send(JSON.stringify(wrapSessionMessage({type:'agent_permission_resolved',payload:{subscriptionId:'s',agentId:'managed',requestId:'request-1',resolution:{behavior:'allow'}}} as Parameters<typeof wrapSessionMessage>[0])))};
 const answerBot=()=>{bot=snapshot('synthetic-bot',{labels:{'moremote.bot':'1'}})};
 return {start,stop,close,alerted,classified,deferred,answer,answerBot,resolves,snapshots:()=>snapshots,advance:(ms:number)=>child!.send({type:'advance',ms})};
}

test('a Bot-started question answered within two minutes never reaches the relay',{timeout:100000},async()=>{
 const f=await fixture();try{
  f.start();await f.classified();
  f.advance(2*MINUTE-10_000);await sleep(CYCLE);
  f.answer();await sleep(1000);
  f.advance(2*MINUTE);await sleep(2*CYCLE);
  assert.deepEqual(await f.alerted(),[]);
  assert.deepEqual(f.resolves,[],'nothing to retract');
 }finally{await f.close()}
});

test('a Bot-started question still pending at three minutes alerts exactly once',{timeout:100000},async()=>{
 const f=await fixture();try{
  f.start();await f.classified();
  f.advance(BOT_GRACE_MS-15_000);await sleep(CYCLE);
  assert.deepEqual(await f.alerted(),[],'not before the grace period ends');
  f.advance(20_000);await until(async()=>(await f.alerted()).length>0,'GRACE_ALERT_MISSING');
  await sleep(2*CYCLE);
  assert.deepEqual(await f.alerted(),['managed']);
 }finally{await f.close()}
});

test('a Bot waiting on its owner holds the fallback until it is free',{timeout:100000},async()=>{
 const f=await fixture({botEscalated:true});try{
  f.start();await f.classified();
  await until(async()=>(await f.alerted()).includes('synthetic-bot'),'BOT_QUESTION_NOT_ALERTED');
  f.advance(BOT_GRACE_MS+5000);await sleep(2*CYCLE);
  assert.deepEqual(await f.alerted(),['synthetic-bot'],'held while the Bot waits on its owner');
  // The owner answers the Bot; the managed question is still pending.
  f.answerBot();f.advance(35_000);
  await until(async()=>(await f.alerted()).includes('managed'),'HELD_ALERT_NOT_RELEASED');
  await sleep(CYCLE);
  assert.deepEqual(await f.alerted(),['synthetic-bot','managed']);
  assert.ok(f.resolves.length<=1,'only the Bot\'s answered question is retracted');
 }finally{await f.close()}
});

test('a restart one minute in alerts at three minutes, not four',{timeout:100000},async()=>{
 const f=await fixture();try{
  f.start();await f.classified();
  f.advance(MINUTE);await sleep(CYCLE);await f.stop();
  const before=f.snapshots();f.start(MINUTE);await until(()=>f.snapshots()>before,'RESTART_SNAPSHOT_MISSING');await sleep(CYCLE);
  // Real seconds move the runtime's clock too, so the margins are wide. A grace period
  // restarted at one minute would end at four; this one must end before then.
  f.advance(BOT_GRACE_MS-MINUTE-45_000);await sleep(CYCLE);
  assert.deepEqual(await f.alerted(),[],'still within the original grace period');
  f.advance(40_000);await until(async()=>(await f.alerted()).length>0,'GRACE_ALERT_MISSING');
  await sleep(CYCLE);
  assert.deepEqual(await f.alerted(),['managed']);
  assert.deepEqual(f.resolves,[],'the deferral retired by the restart was never offered');
 }finally{await f.close()}
});
