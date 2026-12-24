import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import type {OfficialClient} from '../src/official-client.ts';
import {bodies,heartbeat,host,idle,pair,until,waiting} from './finish-fixture.ts';

// Decision 0006: which rows of a timeline are a finished turn, and which one an alert names.
type Host=Awaited<ReturnType<typeof host>>;
const deliver=(h:Host)=>{for(const {id} of h.queue())h.journal.attentionSent(pair.pairId,id)};
const phase=(client:OfficialClient)=>{const agent=client.liveActivitySnapshot()?.agents[0];
 return agent?.finishSettling?'settling':agent?.quietFinish?'quiet':agent?.activeTurn?'running':'finished'};

for(const kind of ['notification','task','compaction','untagged'] as const)for(const live of [true,false])
test(`a ${kind} row between turns is no finished turn (${live?'live directory':'poll only'})`,async t=>{
 const h=await host(t),client=await h.open(live);
 // The owner's finish is found although the row follows it, and stays queued.
 h.daemon.ownerTurn();h.daemon.finish(idle);h.daemon.notice(kind);await client.snapshot();
 await h.arrives(1);h.daemon.notice(kind);await h.quiet(client);
 assert.deepEqual(bodies(h.queue()),['reply of turn 1']);
 deliver(h);h.daemon.notice(kind);await h.quiet(client);
 assert.equal(h.queued(),0,'nothing new to say');
});

test('a row between turns neither wakes an old unread conversation nor empties a silent finish',async t=>{
 const old=new Date(Date.now()-7200_000).toISOString();
 const h=await host(t,{updatedAt:old,requiresAttention:true,attentionReason:'finished',attentionTimestamp:old}),client=await h.open();
 h.daemon.notice();h.daemon.notice('task');await h.quiet(client);
 assert.deepEqual(h.alerts,[]);
 h.daemon.selfTurn(true);h.daemon.finish(waiting);await h.quiet(client);h.daemon.notice('task');await h.quiet(client);
 assert.equal(phase(client),'quiet');
 h.daemon.change(idle);await h.arrives(1);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 1']);
});

for(const live of [true,false])test(`a self-started turn without words says nothing; the finish before it is still the last (${live?'live directory':'poll only'})`,async t=>{
 const h=await host(t),client=await h.open(live);
 h.daemon.selfTurn();h.daemon.finish(waiting);await h.quiet(client);
 h.daemon.selfTurn(true);await client.snapshot();await sleep(50);h.daemon.finish(idle,'silent',true);
 await client.snapshot();await h.arrives(1);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 1']);
 h.daemon.selfTurn(true);await client.snapshot();h.daemon.finish(idle,'silent',true);await h.quiet(client);
 assert.equal(h.alerts.length,1,'and it is announced once');
});

for(const timeline of ['ok','fail','gap','untagged'] as const)test(`a delivered, still unread finish is not sent again after a reconnect (timeline ${timeline})`,async t=>{
 const h=await host(t),first=await h.open();
 h.daemon.ownerTurn();h.daemon.finish(idle,'directory');await h.arrives(1);deliver(h);await h.quiet(first);await first.close();
 if(timeline==='untagged')h.daemon.notice(timeline);else h.mode.timeline=timeline;
 const second=await h.open();await h.quiet(second);
 assert.equal(h.queued(),0);
});

for(const timeline of ['fail','gap'] as const)test(`a silent finish stays silent after a reconnect, then alerts with its text (timeline ${timeline})`,async t=>{
 const h=await host(t),first=await h.open();
 h.daemon.ownerTurn();h.daemon.finish(waiting);await h.arrives(1);deliver(h);
 h.daemon.selfTurn();h.daemon.finish(waiting);await h.quiet(first);await first.close();
 h.mode.timeline=timeline;const second=await h.open();await h.quiet(second);
 assert.equal(h.queued(),0);
 h.mode.timeline='ok';h.daemon.change(idle);await until(()=>h.queued()===1,'LAST_FINISH_LOST');
 assert.deepEqual(bodies(h.queue()),['reply of turn 2']);
});

test('the lock screen shows a finish as running until it is decided, so the relay can announce it',async t=>{
 const h=await host(t),client=await h.open(true,1000),seen:string[]=[];
 const watch=async(done:()=>boolean)=>{while(!done()){const now=phase(client);if(seen.at(-1)!==now)seen.push(now);await sleep(5)}seen.push(phase(client))};
 h.daemon.selfTurn();await until(()=>phase(client)==='running','NOT_RUNNING');
 h.daemon.finish(idle);await watch(()=>h.alerts.length===1);
 assert.deepEqual(seen.filter((value,index)=>value!==seen[index-1]),['running','settling','finished']);
 // Silent while a heartbeat waits; announced once the heartbeat has ended.
 h.daemon.selfTurn(true);h.daemon.finish(heartbeat);await until(()=>phase(client)==='quiet','NOT_QUIET');
 seen.length=0;h.daemon.change(idle);await watch(()=>h.alerts.length===2);
 assert.deepEqual(seen.filter((value,index)=>value!==seen[index-1]),['quiet','settling','finished']);
 // Looking at an announced finish again must not show it as running.
 h.daemon.change({title:'Synthetic rename'});await sleep(50);await client.snapshot();
 assert.equal(phase(client),'finished');
});

for(const sender of ['owner','agent'] as const)test(`the owner's finish alerts when a queued message of the ${sender} follows directly`,async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.ownerTurn();await sleep(50);h.daemon.followedBy(sender);
 await h.arrives(1);await h.quiet(client);
 assert.deepEqual(bodies(h.queue()),['reply of turn 1'],'the message it was queued with does not withdraw it');
 if(sender==='owner'){h.daemon.steer();await until(()=>h.queued()===0,'ANSWERED_ALERT_KEPT')}
 h.daemon.finish(waiting);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),sender==='owner'?['reply of turn 1','reply of turn 2']:['reply of turn 1']);
});

test('a turn the owner stopped, or one they never spoke in, does not alert when the next follows directly',async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.ownerTurn();await sleep(50);h.daemon.followedBy('agent',false);await h.quiet(client);
 h.daemon.followedBy('agent');await h.quiet(client);
 assert.deepEqual(h.alerts,[]);
});
