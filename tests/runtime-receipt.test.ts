import {setTimeout as sleep} from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn,type ChildProcess} from 'node:child_process';
import {createDecipheriv} from 'node:crypto';
import {createServer,type IncomingMessage} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {WebSocketServer} from 'ws';
import {AgentSnapshotPayloadSchema,wrapSessionMessage} from '@getpaseo/protocol/messages';
import {saveConfig,loadConfig} from '../src/config.ts';
import {OperationJournal} from '../src/journal.ts';
import {sealEnvelope,openEnvelope,type Envelope} from '../src/crypto.ts';
import {requestControl,controlEndpoint} from '../src/control.ts';
import type {LiveContribution} from '../src/live-activity.ts';

const pairId='11111111-1111-4111-8111-111111111111',id='22222222-2222-4222-8222-222222222222';
// These subprocess consumers deliberately measure the platform's real 3s poll
// cadence and bounded teardown. IPC advances only Date for 30s/day deadlines;
// faking parent timers cannot drive the independent runtime process.
// Starting the process takes 0.4 s, but up to 17 s was measured on a loaded machine. These are hang limits, not expectations.
async function until(predicate:()=>boolean|Promise<boolean>,message:string,ms=60000){const end=performance.now()+ms;while(performance.now()<end){if(await predicate())return;await sleep(30)}throw Error(message)}
async function bounded<T>(promise:Promise<T>,ms:number,message:string){const deadline=Promise.withResolvers<never>();const timer=setTimeout(()=>deadline.reject(Error(message)),ms);timer.unref();try{return await Promise.race([promise,deadline.promise])}finally{clearTimeout(timer)}}
async function body(req:IncomingMessage){let value='';for await(const chunk of req)value+=chunk;return value?JSON.parse(value):null}
async function fixture(options:{locallyRetired?:boolean;withActivity?:boolean;registerLate?:boolean;loseDiscovery?:boolean;workspaceTitleHint?:boolean;rotateOnTerminal?:boolean;rejectAlertDuringRotation?:boolean;loseRunning?:boolean;pending?:boolean;receiptFailure?:boolean;receiptLosses?:number;stateLosses?:number;retired?:boolean;missing?:boolean;catalogSkew?:boolean;transient?:boolean;stallSnapshot?:boolean;snapshotDelayMs?:number;seedReceipt?:boolean;pause?:{path:'live-activity'|'state'|'receipt';status:429|503;seconds:number}}={}){
 // A short private fixture root avoids Darwin's sockaddr_un limit even when TMPDIR is long.
 // Production socket placement/ownership checks remain unchanged.
 const root=await mkdtemp(join(process.platform==='win32'?tmpdir():'/tmp','mrr-')),dir=join(root,'c');
 const daemon=new WebSocketServer({host:'127.0.0.1',port:0});await once(daemon,'listening');const daemonAddress=daemon.address();assert.ok(daemonAddress&&typeof daemonAddress!=='string');
 const counts={controls:0,commands:0,live:0,pair:0,receipts:0,attention:0,ownFinish:0,snapshots:0,updates:0,mutations:0};const states:string[]=[];const requests:{path:string;method:string;at:number;body:unknown}[]=[];let pauseAt=0;let child:ChildProcess|undefined;let exited:Promise<unknown>|undefined;
 const syntheticAgent=AgentSnapshotPayloadSchema.parse({id:'a',provider:'claude',cwd:'/private/project',model:null,createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z',lastUserMessageAt:null,status:options.pending===false?'idle':'running',capabilities:{supportsStreaming:true,supportsSessionPersistence:true,supportsDynamicModes:false,supportsMcpServers:false,supportsReasoningStream:false,supportsToolInvocations:true},currentModeId:null,availableModes:[],pendingPermissions:options.pending===false?[]:[{id:'pending-plan',provider:'claude',name:'Plan',kind:'plan',actions:[{id:'yes',label:'Implement',behavior:'allow'}],input:{plan:'Synthetic plan'}}],persistence:null,title:'Private task'});
 const subscriptionId='44444444-4444-4444-8444-444444444444',generation='55555555-5555-4555-8555-555555555555';
 const registrationId='66666666-6666-4666-8666-666666666666',createdAt=Date.now(),deadline=createdAt+600000;
 const interest=options.withActivity?await sealEnvelope(Buffer.alloc(32,7),{
  version:1,pairId,id:subscriptionId,channel:'activityInterest',issuedAt:createdAt,expiresAt:deadline,
 },{version:2,subscriptionId,generation,hostID:'host',hostLifetime:generation,daemonServerId:'d',
  displayKey:Buffer.alloc(32,9).toString('base64url'),createdAt,deadline,
  ...(options.workspaceTitleHint?{titleHints:[{agentId:syntheticAgent.id,workspaceId:'workspace',source:'workspace'}]}:{})}):undefined;
 const phases:string[]=[],runningBodies:unknown[]=[];let rotated=false;
 const queuedAlerts=new Set(['33333333-3333-4333-8333-333333333333','88888888-8888-4888-8888-888888888888']);
 const relay=createServer(async(req,res)=>{const path=req.url||'';const value=await body(req);requests.push({path,method:req.method||'',at:performance.now(),body:value});res.setHeader('Content-Type','application/json');const fail=(code:string,http=409)=>{res.writeHead(http);res.end(JSON.stringify({ok:false,error:{code,message:'Synthetic fixture failure'}}))};
  if(options.pause&&!pauseAt&&path.endsWith('/'+options.pause.path)){pauseAt=performance.now();res.setHeader('Retry-After',String(options.pause.seconds));return fail('cost_guard_closed',options.pause.status)}
  const registered=options.withActivity&&(!options.registerLate||sequence>=2);
  res.setHeader('x-moremote-live-active',registered?'1':'0');
  if(options.withActivity){res.setHeader('x-moremote-live-activity','2');res.setHeader('x-moremote-notification-preview','1')}
  if(path.endsWith('/events')){
   const candidates:string[]=value.activity?.candidates.map((candidate:{phase:string})=>candidate.phase)??[];
   if(candidates.includes('running')){
    runningBodies.push(value.activity);
    if(options.loseRunning&&runningBodies.length===1){res.destroy();return}
   }
   const rotate=options.rotateOnTerminal&&!rotated&&candidates.includes('finished');
   if(rotate)rotated=true;
   const acceptAttention=!rotate||!options.rejectAlertDuringRotation;
   // The live conversation's own finish alerts too (decision 0006); the alerts these tests queue are counted apart.
   if(acceptAttention)for(const {id} of value.attention as {id:string}[])if(queuedAlerts.has(id))counts.attention++;else counts.ownFinish++;
   if(value.activity){counts.updates++;if(!rotate)phases.push(...candidates)}
   return res.end(JSON.stringify({ok:true,attention:value.attention.map((notice:{id:string})=>({id:notice.id,accepted:acceptAttention})),
    ...(value.activity?{activity:rotate?{accepted:false,code:'live_activity_generation_changed'}:{accepted:true}}:{})}));
  }
  if(path.endsWith('/live-activity')){
   counts.live++;
   if(options.loseDiscovery&&counts.live===1){res.destroy();return}
   if(options.missing)return fail('pair_not_found',404);
   if(options.retired)return fail('pair_not_active');
   if(options.transient)return fail('temporarily_unavailable',503);
   return res.end(JSON.stringify({ok:true,liveActivity:registered&&interest?{registrationId:rotated?'77777777-7777-4777-8777-777777777777':registrationId,interest}:null}));
  }
  if(path.endsWith('/controls')){counts.controls++;if(options.missing)return fail('pair_not_found',404);if(options.transient)return fail('temporarily_unavailable',503);return res.end(JSON.stringify({ok:true,controls:[]}))}
  if(path.endsWith('/receipt')){counts.receipts++;if(counts.receipts<=(options.receiptLosses??0)){res.destroy();return}if(options.missing)return fail('pair_not_found',404);if(options.receiptFailure)return fail('receipt_revision_conflict');return res.end(JSON.stringify({ok:true}))}
  if(path.endsWith('/commands')){counts.commands++;if(options.retired)return fail('pair_not_active');return res.end(JSON.stringify({ok:true,commands:[],hasMore:false}))}
  if(path.endsWith('/state')){states.push(JSON.stringify(value.envelope));if(options.retired)return fail('pair_not_active');if(options.catalogSkew&&states.length===1)return fail('route_not_found',404);if(states.length<=(options.stateLosses||0)){res.destroy();return}return res.end(JSON.stringify({ok:true}))}
  if(path.endsWith('/attention')){counts.attention++;return res.end(JSON.stringify({ok:true}))}
  counts.pair++;if(options.missing)return fail('pair_not_found',404);if(options.catalogSkew&&counts.pair===1)return fail('route_not_found',404);res.end(JSON.stringify({ok:true,pair:{state:options.retired?'revoked':'active',pendingClaim:null,activationProof:null}}));
 });relay.listen(0,'127.0.0.1');await once(relay,'listening');const relayAddress=relay.address();assert.ok(relayAddress&&typeof relayAddress!=='string');
 daemon.on('connection',socket=>{const reply=(message:unknown)=>socket.send(JSON.stringify(wrapSessionMessage(message)));socket.on('message',data=>{const f=JSON.parse(data.toString());if(f.type==='hello')reply({type:'status',payload:{status:'server_info',serverId:'d',hostname:'Synthetic',features:{explicitEventSubscriptions:true,ownedSubscriptions:true}}});else if(f.type==='ping')socket.send(JSON.stringify({type:'pong'}));else if(f.type==='session'){const m=f.message;if(m.type==='session.events.set_subscription.request')reply({type:'session.events.set_subscription.response',payload:{requestId:m.requestId,subscriptionId:'s'}});else if(m.type==='fetch_workspaces_request')reply({type:'fetch_workspaces_response',payload:{requestId:m.requestId,subscriptionId:'workspaces',entries:[],pageInfo:{nextCursor:null,prevCursor:null,hasMore:false}}});else if(m.type==='fetch_agents_request'){if(!m.subscribe)counts.snapshots++;if(m.subscribe||!options.stallSnapshot)void sleep(options.snapshotDelayMs||0,undefined,{ref:false}).then(()=>{if(socket.readyState===1)reply({type:'fetch_agents_response',payload:{requestId:m.requestId,...(m.subscribe?{subscriptionId:'agents'}:{}),entries:[{agent:syntheticAgent,project:{projectKey:'project',projectName:'Private project',checkout:{cwd:syntheticAgent.cwd,isGit:true,currentBranch:null,remoteUrl:null,isPaseoOwnedWorktree:false}}}],pageInfo:{nextCursor:null,prevCursor:null,hasMore:false}}})})}else if(m.type==='subscription.release.request')reply({type:'subscription.release.response',payload:{requestId:m.requestId}});else if(m.type==='send_agent_message_request'||m.type==='agent_permission_response')counts.mutations++}})});
 let sequence=0;
 const transition=(status:'running'|'idle',updatedAt=new Date().toISOString(),agentId=syntheticAgent.id)=>{
  const turnTime=new Date(createdAt-1000).toISOString();
  const agent=AgentSnapshotPayloadSchema.parse({...syntheticAgent,id:agentId,status,lastUserMessageAt:turnTime,updatedAt,
   ...(options.workspaceTitleHint?{workspaceId:'workspace'}:{}),
   ...(status==='running'?{activeTurn:{turnId:'turn',startedAt:turnTime}}:{activeTurn:null,requiresAttention:true,attentionReason:'finished',attentionTimestamp:updatedAt})});
  for(const socket of daemon.clients)socket.send(JSON.stringify(wrapSessionMessage({
   type:'agent_update',payload:{kind:'upsert',agent,subscriptionId:'agents',seq:++sequence},
  })));
 };
 const pair={pairId,rootKey:Buffer.alloc(32,7).toString('base64url'),hostToken:Buffer.alloc(32,8).toString('base64url'),active:!options.locallyRetired,daemonServerId:'d',...(options.locallyRetired?{relayRetiredAt:createdAt}:{})};
 await saveConfig(dir,{version:1,clientId:'moremote-cli-runtime-test',target:'tcp://127.0.0.1:'+daemonAddress.port+'?password=synthetic',paseoHome:join(root,'official'),daemonServerId:'d',apiOrigin:'http://127.0.0.1:'+relayAddress.port,allowLoopbackHttp:true,cloudEnabled:true,pairs:[pair]});
 const now=Date.now();const journal=new OperationJournal(join(dir,'journal.sqlite'));try{
  const command=await sealEnvelope(Buffer.alloc(32,7),{version:1,pairId,id,channel:'command',issuedAt:now,expiresAt:now+300000},{type:'send',agentId:'a',messageId:id,text:'synthetic'});journal.prepare(command);journal.dispatched(pairId,id);
  if(options.seedReceipt){const receipt=await sealEnvelope(Buffer.alloc(32,7),{version:1,pairId,id,channel:'receipt',issuedAt:now,expiresAt:now+600000},{operationId:id,state:'accepted',revision:1});journal.outcome(pairId,id,'accepted',receipt)}
  const attentionId='33333333-3333-4333-8333-333333333333';const envelope=await sealEnvelope(Buffer.alloc(32,7),{version:1,pairId,id:attentionId,channel:'attention',issuedAt:now,expiresAt:now+600000},{agentId:'finished-agent',kind:'finished',timestamp:now});journal.queueAttention(pairId,attentionId,envelope.expiresAt,{id:attentionId,kind:'finished',topic:'synthetic',envelope},{agentId:'finished-agent'});
 }finally{journal.close()}
 const queueCompletion=async()=>{
  const id='88888888-8888-4888-8888-888888888888',now=Date.now();
  const envelope=await sealEnvelope(Buffer.alloc(32,7),{version:1,pairId,id,channel:'attention',issuedAt:now,expiresAt:now+600000},
   {agentId:'another-conversation',kind:'finished',timestamp:now});
  const journal=new OperationJournal(join(dir,'journal.sqlite'));
  try{journal.queueAttention(pairId,id,envelope.expiresAt,{id,kind:'finished',topic:'synthetic',envelope},{agentId:'another-conversation'})}
  finally{journal.close()}
 };
 const stop=async()=>{
  if(child&&child.exitCode===null&&child.signalCode===null){await bounded(requestControl(dir,'stop'),2200,'STOP_REQUEST_TIMEOUT').catch(()=>{});try{await bounded(exited!,2200,'RUNTIME_STOP_TIMEOUT')}catch{child.kill('SIGKILL');await bounded(exited!,2200,'RUNTIME_KILL_TIMEOUT')}}
 };
 const close=async()=>{try{await stop()}finally{for(const socket of daemon.clients)socket.terminate();relay.closeAllConnections();const daemonClosed=Promise.withResolvers<void>(),relayClosed=Promise.withResolvers<void>();daemon.close(()=>daemonClosed.resolve());relay.close(()=>relayClosed.resolve());try{await bounded(Promise.all([daemonClosed.promise,relayClosed.promise]),2200,'FIXTURE_SERVER_CLOSE_TIMEOUT')}finally{await rm(root,{recursive:true,force:true})}}};
 const start=()=>{assert.ok(Buffer.byteLength(controlEndpoint(dir))<100||process.platform==='win32');child=spawn(process.execPath,['--import','tsx','--input-type=module','--eval',"import {runRuntime} from './src/runtime.ts';let offset=0;const now=Date.now;Date.now=()=>now()+offset;process.on('message',m=>{if(m.type==='advance')offset+=m.ms});await runRuntime(process.argv[1]);process.disconnect();",dir],{cwd:fileURLToPath(new URL('..',import.meta.url)),stdio:['ignore','ignore','inherit','ipc']});exited=once(child,'exit');};
 return {root,dir,counts,states,requests,phases,runningBodies,transition,queueCompletion,pausedAt:()=>pauseAt,now,start,stop,close,drain:()=>child!.send({kind:'moremote-drain'}),advance:(ms:number)=>child!.send({type:'advance',ms}),alive:()=>!!child&&child.exitCode===null&&child.signalCode===null};
}

test('actual runtime keeps notifications alive despite retained receipt and state publication failures',{timeout:80000},async()=>{
 const f=await fixture({receiptFailure:true,stateLosses:20,seedReceipt:true});
 try{
  f.start();await until(()=>f.states.length>=3,'STATE_RETRY_MISSING');
  assert.ok(f.counts.receipts>=3);assert.equal(f.counts.attention,1);assert.equal(f.counts.live,0);
  assert.equal(new Set(f.states).size,1);
  await until(async()=>{const status=await requestControl(f.dir,'status');return status?.stage==='degraded'&&typeof status.lastError==='string'},'PUBLICATION_FAILURE_WAS_HIDDEN');
  assert.equal(f.counts.mutations,0);assert.equal(f.counts.controls,0);assert.equal(f.counts.commands,0);
 }finally{await f.close()}
});

test('actual runtime retries exact hydration and stops cloud traffic across unchanged measurements',{timeout:80000},async()=>{
 const f=await fixture({stateLosses:2,seedReceipt:true});try{
  f.start();await until(()=>f.states.length>=1,'INITIAL_STATE_MISSING');
  const first=JSON.parse(f.states[0]) as Envelope;const plain=await openEnvelope(Buffer.alloc(32,7),first);
  assert.deepEqual(Object.keys(plain as object).sort(),['daemonServerId','tasks','version']);f.advance(31000);
  await until(()=>f.states.length>=3,'IMMUTABLE_STATE_NOT_RETRIED');
  assert.equal(f.counts.pair,0);assert.equal(f.counts.live,0);assert.equal(f.counts.snapshots,2);
  assert.equal(new Set(f.states).size,1,'lost acknowledgement retains bytes across a newer measurement');
  assert.equal(f.counts.receipts,1);
  const requestCount=f.requests.length;await sleep(3400);
  assert.equal(f.requests.length,requestCount);assert.equal(f.counts.controls,0);assert.equal(f.counts.commands,0);
 }finally{await f.close()}
});

for(const missing of [false,true])test(`actual runtime fences ${missing?'missing':'relay-retired'} pairs without forging endpoint revocation`,{timeout:73000},async()=>{
 const f=await fixture({retired:!missing,missing,seedReceipt:true});try{
  f.start();await until(async()=>{const p=(await loadConfig(f.dir)).pairs[0];return !!p&&!p.active&&typeof p.relayRetiredAt==='number'},'RELAY_RETIREMENT_NOT_PERSISTED');
  const pair=(await loadConfig(f.dir)).pairs[0];assert.equal(pair.revokedAt,undefined);assert.equal(f.counts.mutations,0);
  const reads=f.requests.length;await sleep(3400);assert.equal(f.requests.length,reads,'retired pairs have no background acquisition');
  const journal=new OperationJournal(join(f.dir,'journal.sqlite'));try{assert.equal(journal.revocationTime(pairId),undefined);assert.equal(journal.controlReceipts(pairId,Date.now()).length,0)}finally{journal.close()}
 }finally{await f.close()}
});

test('a missing relay route does not permanently retire an active pair',{timeout:72000},async()=>{
 const f=await fixture({catalogSkew:true,seedReceipt:true});try{
  f.start();await until(()=>f.counts.pair===1,'PAIR_STATUS_NOT_CHECKED');
  await until(()=>f.states.length>=2,'STATE_RETRY_MISSING',6500);
  const pair=(await loadConfig(f.dir)).pairs[0];
  assert.equal(pair.active,true);assert.equal(pair.relayRetiredAt,undefined);
  assert.equal(f.states[0],f.states[1]);assert.equal(f.counts.controls,0);assert.equal(f.counts.commands,0);
 }finally{await f.close()}
});

test('an unfinished local snapshot does not change pair authority and can be stopped',{timeout:72000},async()=>{
 const f=await fixture({transient:true,stallSnapshot:true});try{
  f.start();await until(()=>f.counts.snapshots>0,'SDK_NOT_REACHED');const pair=(await loadConfig(f.dir)).pairs[0];
  assert.equal(pair.active,true);assert.equal(pair.revokedAt,undefined);assert.equal(pair.relayRetiredAt,undefined);
  await bounded(f.stop(),7000,'UNBOUNDED_FIXTURE_TEARDOWN');assert.equal(f.alive(),false);
 }finally{await f.close()}
});

for(const pause of [{path:'state',status:429},{path:'receipt',status:503},{path:'live-activity',status:429}] as const)
test(`actual runtime honors ${pause.status} from ${pause.path} then resumes pending work only`,{timeout:80000},async()=>{
 const seconds=6,f=await fixture({pause:{...pause,seconds},withActivity:pause.path==='live-activity',seedReceipt:true});try{
  f.start();await until(()=>f.pausedAt()>0,'GUARD_RESPONSE_NOT_REACHED');
  const guarded=f.requests.at(-1)!,count=f.requests.length;
  await sleep(3500);assert.equal(f.requests.length,count,'a paused origin sends no requests before the original deadline');
  await until(()=>f.counts.attention>0,'ORIGINAL_RETRY_DEADLINE_NEVER_RESUMED');
  const resumed=f.requests[count];assert.ok(resumed);assert.ok(resumed.at-f.pausedAt()>=seconds*1000-200);
  const retried=f.requests.slice(count).find(request=>request.path===guarded.path);assert.ok(retried);
  assert.deepEqual(retried.body,guarded.body,'immutable publication retains its original bytes');
  assert.equal(f.counts.mutations,0);assert.equal(f.counts.controls,0);assert.equal(f.counts.commands,0);
 }finally{await f.close()}
});

test('parent update drain completes in-flight publication without adding new acquisitions',{timeout:72000},async()=>{
 const f=await fixture({snapshotDelayMs:1500,seedReceipt:true});try{
  f.start();await until(()=>f.counts.snapshots>0,'IN_FLIGHT_CYCLE_NOT_REACHED');f.drain();
  await until(()=>!f.alive(),'DRAIN_NEVER_FINISHED');
  assert.equal(f.counts.attention,2,'publish the durable completion and the newly observed pending request');
  assert.equal(f.counts.commands,0);assert.equal(f.counts.controls,0);
  assert.equal(f.states.length,1);assert.equal(f.counts.mutations,0);assert.equal(await requestControl(f.dir,'status'),null);
  const journal=new OperationJournal(join(f.dir,'journal.sqlite'));try{assert.equal(journal.get(pairId,id)?.state,'accepted')}finally{journal.close()}
 }finally{await f.close()}
});

test('durable attention is delivered without any recurring cloud request on a quiet host',{timeout:72000},async()=>{
 const f=await fixture({pending:false,seedReceipt:true});try{
  f.start();await until(()=>f.counts.attention===1,'DURABLE_COMPLETION_NOT_PUBLISHED');
  const first=f.requests.length;await sleep(3400);
  assert.equal(f.counts.controls,0);
  assert.equal(f.counts.commands,0);
  assert.equal(f.requests.length,first,'no new requests after the outbox drains');
 }finally{await f.close()}
});


test('a live registration is used on real Paseo state transitions and stays quiet during streaming churn',{timeout:86000},async()=>{
 const f=await fixture({withActivity:true,workspaceTitleHint:true,pending:false,seedReceipt:true});
 try{
  f.start();await until(()=>f.counts.attention===1,'INITIAL_NOTIFICATION_MISSING');
  await sleep(100);f.transition('running');
  await until(()=>f.phases.includes('running'),'RUNNING_ACTIVITY_NOT_SENT');
  const requests=f.requests.length,lookups=f.counts.live;
  f.transition('running');
  await sleep(3400);
  assert.equal(f.requests.length,requests,'progress timestamps must not produce network writes');
  f.transition('idle');
  await until(()=>f.phases.includes('finished'),'TERMINAL_ACTIVITY_NOT_SENT');
  const firstTerminal=f.requests.flatMap(request=>
   (request.body as {activity?:LiveContribution}|null)?.activity?.candidates??[]).find(candidate=>candidate.phase==='finished');
  assert.ok(firstTerminal);
  const {version,pairId,id,channel,issuedAt,expiresAt,nonce,ciphertext}=firstTerminal.payload;
  const sealed=Buffer.from(ciphertext,'base64url');
  const phone=createDecipheriv('aes-256-gcm',Buffer.alloc(32,9),Buffer.from(nonce,'base64url'));
  phone.setAAD(Buffer.from(JSON.stringify([version,pairId,id,channel,issuedAt,expiresAt])));
  phone.setAuthTag(sealed.subarray(-16));
  const display=JSON.parse(Buffer.concat([phone.update(sealed.subarray(0,-16)),phone.final()]).toString());
  assert.equal(display.state.title,'Private task','the first completion names the conversation without workspace metadata');
  assert.equal(display.state.agentId,'a');
  assert.equal(f.counts.live,lookups);assert.equal(f.counts.controls,0);assert.equal(f.counts.commands,0);
 }finally{await f.close()}
});

test('the sole terminal event survives an activity registration rotation between lookup and publish',{timeout:84000},async()=>{
 const f=await fixture({withActivity:true,rotateOnTerminal:true,pending:false,seedReceipt:true});
 try{
  f.start();await until(()=>f.counts.attention===1,'INITIAL_NOTIFICATION_MISSING');
  f.transition('running');await until(()=>f.phases.includes('running'),'RUNNING_ACTIVITY_NOT_SENT');
  const before=f.counts.live;
  f.transition('idle');await until(()=>f.phases.includes('finished'),'ROTATED_TERMINAL_ACTIVITY_NOT_SENT');
  assert.equal(f.counts.live,before+1,'a stale registration gets exactly one demand-driven lookup and resend');
  const requests=f.requests.length;await sleep(3400);assert.equal(f.requests.length,requests);assert.equal(f.counts.attention,1);
 }finally{await f.close()}
});

test('a lost running acknowledgement does not consume the newer terminal observation',{timeout:84000},async()=>{
 const f=await fixture({withActivity:true,loseRunning:true,pending:false,seedReceipt:true});
 try{
  f.start();await until(()=>f.counts.attention===1,'INITIAL_NOTIFICATION_MISSING');
  f.transition('running');await until(()=>f.runningBodies.length===1,'RUNNING_WRITE_NOT_ATTEMPTED');
  f.transition('idle');await until(()=>f.phases.includes('finished'),'TERMINAL_HIDDEN_BY_RUNNING_RETRY');
  assert.equal(f.runningBodies.length,2);assert.deepEqual(f.runningBodies[0],f.runningBodies[1]);
  assert.equal(f.counts.controls,0);assert.equal(f.counts.commands,0);
 }finally{await f.close()}
});

test('a lost historical receipt is reconciled after relay retirement without acquiring commands',{timeout:75000},async()=>{
 const f=await fixture({retired:true,seedReceipt:true,receiptLosses:1});try{
  f.start();await until(async()=>!!(await loadConfig(f.dir)).pairs[0]?.relayRetiredAt,'RETIREMENT_NOT_OBSERVED');
  f.advance(61000);await until(()=>f.counts.receipts===2,'HISTORICAL_RECEIPT_NOT_RETRIED');
  const receipts=f.requests.filter(request=>request.path.endsWith('/receipt'));
  assert.deepEqual(receipts[0]?.body,receipts[1]?.body);
  assert.equal(f.counts.controls,0);assert.equal(f.counts.commands,0);assert.equal(f.counts.attention,0);
 }finally{await f.close()}
});

test('a terminal receipt is recovered for a dispatch interrupted before local relay retirement',{timeout:72000},async()=>{
 const f=await fixture({locallyRetired:true,pending:false});try{
  f.start();await until(()=>f.counts.receipts===1,'DISPATCH_OUTCOME_NEVER_RECONCILED');
  assert.equal(f.counts.controls,0);assert.equal(f.counts.commands,0);assert.equal(f.counts.live,0);
  assert.equal(f.counts.pair,0);assert.equal(f.counts.mutations,0);
  const receipt=f.requests.find(request=>request.path.endsWith('/receipt'));
  assert.equal((receipt?.body as {state:string})?.state,'unknown');
 }finally{await f.close()}
});

test('an independent alert rejection cannot hide a registration rotation in the terminal batch',{timeout:84000},async()=>{
 const f=await fixture({withActivity:true,rotateOnTerminal:true,rejectAlertDuringRotation:true,pending:false,seedReceipt:true});
 try{
  f.start();await until(()=>f.counts.attention===1,'INITIAL_NOTIFICATION_MISSING');
  f.transition('running');await until(()=>f.phases.includes('running'),'RUNNING_ACTIVITY_NOT_SENT');
  const before=f.counts.live;
  await f.queueCompletion();
  f.transition('idle');await until(()=>f.phases.includes('finished')&&f.counts.attention===2,'MIXED_ACK_LOST_TERMINAL_UPDATE');
  assert.equal(f.counts.live,before+1);assert.ok(f.counts.ownFinish<=1);
  assert.equal(f.counts.controls,0);assert.equal(f.counts.commands,0);
 }finally{await f.close()}
});

test('inactive phone never receives blind live discovery on status changes',{timeout:78000},async()=>{
 const f=await fixture({pending:false,seedReceipt:true});
 try{
  f.start();await until(()=>f.counts.attention===1,'INITIAL_NOTIFICATION_MISSING');
  f.transition('running');await sleep(1000);await f.queueCompletion();f.transition('idle');
  await until(()=>f.counts.attention===2,'NOTIFICATION_MISSING');
  assert.equal(f.counts.live,0);assert.equal(f.counts.pair,0);
 }finally{await f.close()}
});

test('late registration survives a cached negative and a sole finish without an alert',{timeout:78000},async()=>{
 const f=await fixture({withActivity:true,registerLate:true,pending:false,seedReceipt:true});
 try{
  f.start();await until(()=>f.counts.attention===1,'INITIAL_NOTIFICATION_MISSING');
  f.transition('running');await sleep(1200);
  assert.equal(f.counts.live,0);
  f.transition('idle');await until(()=>f.phases.includes('finished'),'LATE_REGISTRATION_LOST');
  assert.equal(f.counts.live,1);
 }finally{await f.close()}
});

test('a delayed alert supplies the negative hint without a preceding pair GET',{timeout:76000},async()=>{
 const f=await fixture({pending:false,seedReceipt:true});
 try{
  f.start();await until(()=>f.counts.attention===1,'INITIAL_NOTIFICATION_MISSING');
  f.transition('running');await sleep(300);
  f.transition('idle');await sleep(250);
  await f.queueCompletion();
  await until(()=>f.counts.attention===2,'DELAYED_ALERT_NOT_SENT');
  await sleep(3400);
  assert.equal(f.counts.pair,0,'the event response already answers discovery');
  assert.equal(f.counts.live,0);
 }finally{await f.close()}
});

test('terminal list shrink and timestamp churn never bypass a fresh negative hint',{timeout:79000},async()=>{
 const f=await fixture({pending:false,seedReceipt:true});
 try{
  f.start();await until(()=>f.counts.attention===1,'INITIAL_NOTIFICATION_MISSING');
  f.transition('idle',new Date().toISOString(),'b');
  f.transition('idle');
  await until(()=>f.counts.pair>=1,'NO_SOLE_FINISH_CHECK');
  await sleep(250);
  f.transition('running'); // A leaves the terminal list while B stays finished.
  await sleep(300);
  f.transition('idle',new Date().toISOString(),'b'); // Same user turn, refreshed timestamp.
  await sleep(3500);
  assert.equal(f.counts.pair,1,'only the original unseen completions warrant a lookup');
  assert.equal(f.counts.live,0);
 }finally{await f.close()}
});

test('a lost lookup after a late positive alert hint retries discovery without replaying the alert',{timeout:80000},async()=>{
 const f=await fixture({pending:false,seedReceipt:true,withActivity:true,registerLate:true,loseDiscovery:true});
 try{
  f.start();await until(()=>f.counts.attention===1,'INITIAL_NOTIFICATION_MISSING');
  f.transition('running');await sleep(300);
  f.transition('idle');await sleep(250);
  await f.queueCompletion();
  await until(()=>f.counts.attention===2,'DELAYED_ALERT_NOT_SENT');
  await until(()=>f.phases.includes('finished'),'TERMINAL_DISCOVERY_NOT_RETRIED',7500);
  assert.equal(f.counts.attention,2);assert.ok(f.counts.ownFinish<=1);
  assert.equal(f.counts.live,2);
 }finally{await f.close()}
});
