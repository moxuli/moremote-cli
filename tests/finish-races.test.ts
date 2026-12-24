import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {ID,SETTLE,bodies,host,idle,pair,until,waiting} from './finish-fixture.ts';
import {LIMITS} from '../src/limits.ts';

// Decision 0006 when answers, turns and connections overlap.
/** A wait that a busy machine does not outlast between two steps. */
const LONG=2000;
const TIMELINE='fetch_agent_timeline_request',AGENT='fetch_agent_request',DIRECTORY='fetch_agents_request';

for(const foreground of [false,true])test(`the owner's finish survives a self-started turn that finishes while it is read (${foreground?'mark cleared':'mark kept'})`,async t=>{
 const h=await host(t),client=await h.open(),read=h.hold(TIMELINE);
 h.daemon.ownerTurn();h.daemon.finish(waiting);await read.reached();
 h.daemon.selfTurn(foreground);h.daemon.finish(waiting);await sleep(100);
 read.release();await h.arrives(1);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 1'],'only the owner\'s turn');
 h.daemon.change(idle);await h.arrives(2);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 1','reply of turn 2'],'the last one follows when nothing is awaited');
});

test('the last self-started turn still alerts after a reconnect, under the owner\'s older unread mark',async t=>{
 const h=await host(t),first=await h.open();
 h.daemon.ownerTurn();h.daemon.finish(waiting);await h.arrives(1);await until(()=>h.queued()===1,'NOT_QUEUED');
 h.daemon.selfTurn();h.daemon.finish(waiting);await h.quiet(first);await first.close();
 h.daemon.change(idle);
 const second=await h.open();await second.snapshot();
 await until(()=>bodies(h.alerts).at(-1)==='reply of turn 2','LAST_FINISH_LOST');await h.quiet(second);
 assert.deepEqual(bodies(h.queue()),['reply of turn 2'],'queued as a new alert that replaces the older one');
});

test('a finish held longer than an alert lives is still owed after a reconnect',async t=>{
 const h=await host(t),first=await h.open();
 h.daemon.selfTurn();h.daemon.finish(waiting);await h.quiet(first);await first.close();
 const real=Date.now;t.mock.method(Date,'now',()=>real()+2*LIMITS.snapshotMs);
 h.daemon.change({...idle,updatedAt:h.daemon.current().updatedAt});
 const second=await h.open();await second.snapshot();await h.arrives(1);await h.quiet(second);
 assert.equal(h.alerts.length,1);
});

test('a directory poll read before the finish does not drop the held finish',async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.selfTurn();await sleep(50);
 const poll=h.hold(DIRECTORY),polled=client.snapshot();await poll.reached();
 h.daemon.finish(waiting);await sleep(150);
 poll.release();await polled;
 h.daemon.change(idle);await sleep(SETTLE*3);
 assert.deepEqual(bodies(h.alerts),['reply of turn 1']);
});

test('a new turn keeps the owner\'s undelivered alert; reading the conversation withdraws it',async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.ownerTurn();h.daemon.finish(waiting);await until(()=>h.queued()===1,'NOT_QUEUED');
 h.daemon.selfTurn(true);await h.quiet(client);
 assert.equal(h.queued(),1,'the turn cleared the mark, not the owner');
 h.daemon.finish(waiting);await h.quiet(client);assert.equal(h.queued(),1);
 h.daemon.read();await until(()=>h.queued()===0,'READ_ALERT_KEPT');
 // An autonomous turn keeps the mark, so a read during it is visible too.
 h.daemon.ownerTurn();h.daemon.finish(waiting);await until(()=>h.queued()===1,'NOT_QUEUED');
 h.daemon.selfTurn();await sleep(50);h.daemon.read();await until(()=>h.queued()===0,'READ_ALERT_KEPT');
});

test('without the live directory the poll keeps an undelivered alert when a new turn cleared the mark',async t=>{
 const h=await host(t),client=await h.open(false);
 h.daemon.ownerTurn();h.daemon.finish(waiting);await client.snapshot();await until(()=>h.queued()===1,'NOT_QUEUED');
 h.daemon.selfTurn(true);await client.snapshot();assert.equal(h.queued(),1);
 h.daemon.finish(waiting);h.daemon.read();await client.snapshot();assert.equal(h.queued(),0);
});

test('an error alerts while the previous finish is still being read, also when the next turn clears it',async t=>{
 const h=await host(t),client=await h.open(),read=h.hold(TIMELINE);
 h.daemon.ownerTurn();h.daemon.finish(waiting);await read.reached();
 h.daemon.selfTurn();h.daemon.fail();h.daemon.selfTurn(true);
 await until(()=>h.alerts.some(alert=>alert.kind==='error'),'ERROR_WAITED');
 read.release();await h.quiet(client);
 assert.equal(h.alerts.filter(alert=>alert.kind==='error').length,1);
 assert.deepEqual(h.queue().map(alert=>alert.kind),['error'],'the older finish does not replace it');
});

test('a finish found by the poll waits like any other: a turn that follows at once keeps it silent',async t=>{
 const h=await host(t),client=await h.open(false,LONG);
 h.daemon.selfTurn();h.daemon.finish(idle);await client.snapshot();await sleep(100);
 assert.equal(h.alerts.length,0,'not before the settle time');
 h.daemon.selfTurn();await client.snapshot();await sleep(LONG*1.5);
 assert.equal(h.alerts.length,0);
 h.daemon.finish(idle);await client.snapshot();await h.arrives(1);
 assert.deepEqual(bodies(h.alerts),['reply of turn 2']);
});

test('work that appears during the last read before a release stops it',async t=>{
 const h=await host(t),client=await h.open(false);
 h.daemon.selfTurn();h.daemon.finish(waiting);await client.snapshot();await sleep(100);
 const read=h.hold(AGENT);h.daemon.change(idle);await client.snapshot();await read.reached();
 h.daemon.change(waiting);await client.snapshot();read.release();await sleep(SETTLE*2);
 assert.equal(h.alerts.length,0);
 h.daemon.change(idle);await client.snapshot();await h.arrives(1);
});

test('an archived or removed conversation keeps nothing held',async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.selfTurn();h.daemon.finish(waiting);const at=Date.parse(h.daemon.current().attentionTimestamp!);
 await until(()=>h.journal.heldTurn(ID,at)==='t1','NOT_HELD');
 h.daemon.remove();await until(()=>!h.journal.heldTurn(ID,at),'HOLD_KEPT');
 await sleep(SETTLE*2);assert.equal(h.alerts.length,0);
 assert.equal(client.liveActivitySnapshot()?.agents.length,0);
});

test('the owner\'s finish alerts without their message clock, also when the next turn has begun',async t=>{
 const h=await host(t),client=await h.open();
 h.daemon.ownerTurn(false);h.daemon.finish(waiting);h.daemon.selfTurn(true);
 await h.arrives(1);await h.quiet(client);
 assert.deepEqual(bodies(h.alerts),['reply of turn 1']);
});

test('the daemon\'s event repeated after a reconnect sends nothing twice',async t=>{
 const h=await host(t),first=await h.open();
 h.daemon.selfTurn();h.daemon.finish(idle,'directory');await until(()=>h.queued()===1,'NOT_QUEUED');
 h.journal.attentionSent(pair.pairId,h.queue()[0].id);await first.close();
 const second=await h.open();h.daemon.repeatEvent();await h.quiet(second);
 assert.equal(h.queued(),0);
});
