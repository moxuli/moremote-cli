import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgentSnapshotPayloadSchema,type AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {OperationJournal} from '../src/journal.ts';
import {queueAttention} from '../src/runtime.ts';
import {errorDeferral,requestDeferral,settleDeferrals,stillOwed} from '../src/attention-deferral.ts';
import {BOT_GRACE_MS,DEFER_EXPIRY_MARGIN_MS,ESCALATED_RECHECK_MS,type AgentReads} from '../src/attention-quieting.ts';
import {LIMITS} from '../src/limits.ts';

const pair={pairId:'11111111-1111-4111-8111-111111111111',rootKey:Buffer.alloc(32,7).toString('base64url'),hostToken:'synthetic',active:true};
const request={id:'r',provider:'claude',name:'AskUserQuestion',kind:'question' as const,input:{questions:[{question:'Which color?',options:[{label:'Red'},{label:'Blue'}]}]}};
const bot={id:'synthetic-bot'};
async function journalAt(run:(open:()=>OperationJournal)=>Promise<void>){
 const dir=await mkdtemp(join(tmpdir(),'moremote-deferral-'));const path=join(dir,'journal.sqlite');
 const opened:OperationJournal[]=[];
 try{await run(()=>{const journal=new OperationJournal(path);opened.push(journal);return journal})}
 finally{for(const journal of opened)try{journal.close()}catch{}await rm(dir,{recursive:true,force:true})}
}
/** A request alert held by a Bot, as the official client queues it. */
async function deferRequest(journal:OperationJournal,generation:string,now:number){
 journal.syncRequests('d','a',generation,[request]);
 const occurrence=journal.currentOccurrence('d','a','r')!;
 const deferral=requestDeferral('d','a',request,occurrence.fingerprint);
 const firstSeen=journal.defer(deferral.key,deferral.subject,bot,now);
 await queueAttention(journal,pair,{agentId:'a',requestId:'r',occurrence,sourceFingerprint:occurrence.fingerprint,kind:'question',timestamp:occurrence.createdAt,
  deferUntil:firstSeen+BOT_GRACE_MS,deferralKey:deferral.key},now);
 return deferral;
}
const due=(journal:OperationJournal,now:number)=>journal.attention(pair.pairId,now).map(row=>row.id);

test('a deferred alert is not due before its grace period or before its re-check',async()=>{await journalAt(async open=>{
 const journal=open(),t0=Date.now();
 const deferral=await deferRequest(journal,'g',t0);
 await queueAttention(journal,pair,{agentId:'b',kind:'finished',timestamp:t0},t0);
 assert.equal(due(journal,t0).length,1,'an ordinary alert is due at once');
 assert.equal(due(journal,t0+BOT_GRACE_MS-1).length,1);
 assert.deepEqual(journal.dueDeferrals(t0+BOT_GRACE_MS-1),[]);
 assert.equal(due(journal,t0+BOT_GRACE_MS).length,1,'due, but not yet re-checked');
 assert.deepEqual(journal.dueDeferrals(t0+BOT_GRACE_MS).map(row=>row.key),[deferral.key]);
 journal.settleDeferral(deferral.key,true,t0+BOT_GRACE_MS);
 assert.equal(due(journal,t0+BOT_GRACE_MS).length,2,'released');
 assert.deepEqual(journal.dueDeferrals(t0+BOT_GRACE_MS),[]);
})});

test('a deferral retired before release is never offered to or retracted from the relay',async()=>{await journalAt(async open=>{
 const journal=open(),t0=Date.now();
 await deferRequest(journal,'g',t0);
 journal.resolution('d','a','r','g',{behavior:'allow'},t0+1000);
 assert.equal(due(journal,t0+BOT_GRACE_MS).length,0);
 assert.deepEqual(journal.dueDeferrals(t0+BOT_GRACE_MS),[]);
 assert.deepEqual(journal.attentionResolutions(pair.pairId),[],'nothing to retract');

 const error=errorDeferral('d','e',t0);journal.defer(error.key,error.subject,bot,t0);
 await queueAttention(journal,pair,{agentId:'e',kind:'error',timestamp:t0,deferUntil:t0+BOT_GRACE_MS,deferralKey:error.key},t0);
 journal.settleDeferral(error.key,false,t0+BOT_GRACE_MS);
 assert.equal(due(journal,t0+BOT_GRACE_MS).length,0,'retired at the re-check');
 assert.deepEqual(journal.attentionResolutions(pair.pairId),[]);
})});

test('a released deferral is retracted like any alert',async()=>{await journalAt(async open=>{
 const journal=open(),t0=Date.now();
 const deferral=await deferRequest(journal,'g',t0);
 journal.settleDeferral(deferral.key,true,t0+BOT_GRACE_MS);
 const [id]=due(journal,t0+BOT_GRACE_MS);journal.attentionSent(pair.pairId,id);
 journal.resolution('d','a','r','g',{behavior:'allow'},t0+BOT_GRACE_MS+1);
 assert.deepEqual(journal.attentionResolutions(pair.pairId).map(row=>row.id),[id]);
})});

test('neither a restart nor a new daemon generation restarts the grace period',async()=>{await journalAt(async open=>{
 let journal=open();const t0=Date.now();
 const first=await deferRequest(journal,'g1',t0);
 journal.close();journal=open();
 // The companion reconnects a minute later: a new generation retires the old occurrence.
 journal.retireGeneration('d','g2');
 assert.deepEqual(journal.attentionResolutions(pair.pairId),[],'the retired deferral was never offered');
 const again=await deferRequest(journal,'g2',t0+60_000);
 assert.equal(again.key,first.key,'the same request keeps its identity');
 assert.deepEqual(journal.dueDeferrals(t0+BOT_GRACE_MS-1),[],'not due at 2:59');
 assert.deepEqual(journal.dueDeferrals(t0+BOT_GRACE_MS).map(row=>({key:row.key,firstSeen:row.firstSeen})),[{key:first.key,firstSeen:t0}],'due at 3:00, not 4:00');
 // First seen long ago: due at once.
 const late=errorDeferral('d','old',t0);journal.defer(late.key,late.subject,bot,t0-BOT_GRACE_MS*2);
 assert.equal(journal.defer(late.key,late.subject,bot,t0),t0-BOT_GRACE_MS*2);
})});

test('an older journal gains the grace columns and keeps its queued alerts',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'moremote-deferral-migrate-'));const path=join(dir,'journal.sqlite');
 try{
  new OperationJournal(path).close();
  const legacy=new DatabaseSync(path);
  legacy.exec('DROP TABLE attention');
  legacy.exec('CREATE TABLE attention(pairId TEXT NOT NULL,id TEXT NOT NULL,expiresAt INTEGER NOT NULL,body TEXT NOT NULL,sent INTEGER NOT NULL DEFAULT 0,agentId TEXT,requestId TEXT,requestBinding TEXT,resolvedAt INTEGER,resolveSent INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(pairId,id))');
  legacy.prepare('INSERT INTO attention(pairId,id,expiresAt,body,agentId) VALUES(?,?,?,?,?)').run(pair.pairId,'legacy',Date.now()+60_000,JSON.stringify({id:'legacy'}),'a');
  legacy.close();
  const journal=new OperationJournal(path);
  try{assert.deepEqual(due(journal,Date.now()),['legacy'])}finally{journal.close()}
  const reopened=new OperationJournal(path);reopened.close();
 }finally{await rm(dir,{recursive:true,force:true})}
});

const now=Date.now();
function snapshot(id:string,fields:Record<string,unknown>={}):AgentSnapshotPayload{
 return AgentSnapshotPayloadSchema.parse({id,provider:'claude',cwd:'/synthetic/project',model:null,createdAt:new Date(now-7200_000).toISOString(),updatedAt:new Date(now).toISOString(),
  lastUserMessageAt:new Date(now-3600_000).toISOString(),status:'idle',
  capabilities:{supportsStreaming:true,supportsSessionPersistence:true,supportsDynamicModes:false,supportsMcpServers:false,supportsReasoningStream:false,supportsToolInvocations:true},
  currentModeId:null,availableModes:[],pendingPermissions:[],persistence:null,title:id,labels:{},...fields});
}
function reads(agents:AgentSnapshotPayload[],linked?:AgentSnapshotPayload[]|Error):AgentReads{
 return {async agent(id){return agents.find(agent=>agent.id===id)??null},
  ...(linked?{async linkedAgent(_server:string,id:string){if(linked instanceof Error)throw linked;return linked.find(agent=>agent.id===id)??null}}:{})};
}
const idleBot=snapshot('synthetic-bot',{labels:{'moremote.bot':'1'}});
const escalated=snapshot('synthetic-bot',{labels:{'moremote.bot':'1'},status:'running',pendingPermissions:[{...request,id:'bot-question'}]});

test('a pending request is owed unless it changed or went away; a Bot waiting on its owner postpones it',async()=>{
 const deferral={...requestDeferral('d','a',request),bot};
 const asking=snapshot('a',{status:'running',pendingPermissions:[request]});
 assert.equal(await stillOwed(deferral,reads([asking,idleBot])),'owed');
 assert.equal(await stillOwed(deferral,reads([snapshot('a'),idleBot])),'handled','answered');
 assert.equal(await stillOwed(deferral,reads([snapshot('a',{pendingPermissions:[{...request,input:{questions:[]}}]}),idleBot])),'handled','replaced under the same ID');
 assert.equal(await stillOwed(deferral,reads([idleBot])),'handled','the conversation is gone');
 assert.equal(await stillOwed(deferral,reads([asking,escalated])),'escalated','the Bot waits on its owner');
 assert.equal(await stillOwed(deferral,reads([asking])),'owed','the Bot is gone: no evidence');
 assert.equal(await stillOwed(deferral,{async agent(){throw Error('READ_FAILED')}}),'owed','a failed read alerts');
 const remote={...deferral,bot:{id:'synthetic-bot',serverId:'srv_far'}};
 assert.equal(await stillOwed(remote,reads([asking],[escalated])),'escalated','a linked Bot escalated');
 assert.equal(await stillOwed(remote,reads([asking],[idleBot])),'owed');
 assert.equal(await stillOwed(remote,reads([asking],Error('LINKED_HOST_TIMEOUT'))),'owed','linked host unreachable');
 assert.equal(await stillOwed(remote,reads([asking,escalated])),'owed','no route to the linked Bot');
});

test('an error is still owed until its attention clears or a new turn starts',async()=>{
 const at=now-1000,stamp=new Date(at).toISOString();
 const deferral={...errorDeferral('d','a',at),bot};
 const failed=(fields:Record<string,unknown>={})=>snapshot('a',{status:'error',requiresAttention:true,attentionReason:'error',attentionTimestamp:stamp,...fields});
 assert.equal(await stillOwed(deferral,reads([failed(),idleBot])),'owed');
 assert.equal(await stillOwed(deferral,reads([failed({requiresAttention:false}),idleBot])),'handled','the owner opened it');
 assert.equal(await stillOwed(deferral,reads([failed({status:'running',activeTurn:{turnId:'t9',startedAt:stamp}}),idleBot])),'handled','a new turn started');
 assert.equal(await stillOwed(deferral,reads([failed({attentionTimestamp:new Date(at+5).toISOString()}),idleBot])),'handled','a different error now');
 assert.equal(await stillOwed(deferral,reads([failed(),escalated])),'escalated','the Bot escalated');
});

test('settling checks each due deferral once for every phone',async()=>{await journalAt(async open=>{
 const journal=open(),t0=Date.now();
 const second={...pair,pairId:'22222222-2222-4222-8222-222222222222'};
 const deferral=await deferRequest(journal,'g',t0);
 const occurrence=journal.currentOccurrence('d','a','r')!;
 await queueAttention(journal,second,{agentId:'a',requestId:'r',occurrence,sourceFingerprint:occurrence.fingerprint,kind:'question',timestamp:occurrence.createdAt,deferUntil:t0+BOT_GRACE_MS,deferralKey:deferral.key},t0);
 let calls=0;const asking=snapshot('a',{status:'running',pendingPermissions:[request]});
 await settleDeferrals(journal,{async agent(id){calls++;return [asking,idleBot].find(agent=>agent.id===id)??null}},t0+BOT_GRACE_MS);
 assert.equal(calls,2,'one conversation read and one Bot read');
 assert.equal(due(journal,t0+BOT_GRACE_MS).length,1);
 assert.equal(journal.attention(second.pairId,t0+BOT_GRACE_MS).length,1);
})});

test('fix: a reconnect keeps a deferred alert until its re-check, even if the request is not observed again',async()=>{await journalAt(async open=>{
 const journal=open(),t0=Date.now();
 const deferral=await deferRequest(journal,'g1',t0);
 const [first]=journal.attentionRecords(pair.pairId);
 journal.retireGeneration('d','g2');
 assert.deepEqual(journal.dueDeferrals(t0+BOT_GRACE_MS).map(row=>row.key),[deferral.key],'the conversation fell out of the snapshot: still due');
 await settleDeferrals(journal,reads([snapshot('a',{status:'running',pendingPermissions:[request]}),idleBot]),t0+BOT_GRACE_MS);
 assert.deepEqual(due(journal,t0+BOT_GRACE_MS),[first.id],'released by its re-check');
 // Observed again after the reconnect: the new occurrence replaces it, so it alerts once.
 const replay=await deferRequest(journal,'g3',t0+1000);
 assert.equal(replay.key,deferral.key);
 assert.equal(journal.attentionRecords(pair.pairId).length,1,'one alert per request');
 // A released but unsent alert is retired by a reconnect as before.
 journal.settleDeferral(deferral.key,true,t0+BOT_GRACE_MS);
 journal.retireGeneration('d','g4');
 assert.deepEqual(journal.attentionRecords(pair.pairId),[]);
})});

test('fix: an error first seen when already old is released before its envelope expires',async()=>{await journalAt(async open=>{
 const journal=open(),now=Date.now();
 for(const [age,dueAt] of [[8*60_000,now-8*60_000+LIMITS.snapshotMs-DEFER_EXPIRY_MARGIN_MS],[9.5*60_000,now-9.5*60_000+LIMITS.snapshotMs-DEFER_EXPIRY_MARGIN_MS],[0,now+BOT_GRACE_MS]] as const){
  const at=now-age,error=errorDeferral('d','e'+age,at);
  const firstSeen=journal.defer(error.key,error.subject,bot,now);
  await queueAttention(journal,pair,{agentId:'e'+age,kind:'error',timestamp:at,deferUntil:firstSeen+BOT_GRACE_MS,deferralKey:error.key},now);
  assert.ok(!journal.dueDeferrals(dueAt-1).some(row=>row.key===error.key)||dueAt<=now,'not due early: '+age);
  assert.ok(journal.dueDeferrals(Math.max(dueAt,now)).some(row=>row.key===error.key),'due before expiry: '+age);
 }
})});

test('fix: a Bot waiting on its owner postpones a due alert instead of cancelling it',async()=>{await journalAt(async open=>{
 const journal=open(),t0=Date.now();
 const deferral=await deferRequest(journal,'g',t0);
 const asking=snapshot('a',{status:'running',pendingPermissions:[request]});
 await settleDeferrals(journal,reads([asking,escalated]),t0+BOT_GRACE_MS);
 assert.equal(journal.attentionRecords(pair.pairId).length,1,'still queued');
 assert.deepEqual(due(journal,Date.now()+ESCALATED_RECHECK_MS),[],'held while the Bot waits');
 const recheck=Date.now()+ESCALATED_RECHECK_MS;
 assert.deepEqual(journal.dueDeferrals(recheck).map(row=>row.key),[deferral.key],'checked again later');
 // The owner answered the Bot; the request is still owed.
 await settleDeferrals(journal,reads([asking,idleBot]),recheck);
 assert.equal(due(journal,recheck).length,1,'released once the Bot is free');
 // The last check before expiry releases it even if the Bot still waits.
 const at=Date.now()-LIMITS.snapshotMs+DEFER_EXPIRY_MARGIN_MS-1000;
 const late=errorDeferral('d','late',at);journal.defer(late.key,late.subject,bot,at);
 await queueAttention(journal,pair,{agentId:'late',kind:'error',timestamp:at,deferUntil:at+BOT_GRACE_MS,deferralKey:late.key},Date.now());
 const failed=snapshot('late',{status:'error',requiresAttention:true,attentionReason:'error',attentionTimestamp:new Date(at).toISOString()});
 const before=due(journal,Date.now()).length;
 await settleDeferrals(journal,reads([failed,escalated]),Date.now());
 assert.equal(due(journal,Date.now()).length,before+1,'released at the last chance');
})});
