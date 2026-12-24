import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {SETTLE,bodies,heartbeat,host,idle,until,waiting} from './finish-fixture.ts';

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
 // Long enough that a busy machine does not outlast it between two steps.
 const settle=2000,h=await host(t),client=await h.open(true,settle);
 h.daemon.selfTurn();h.daemon.finish(waiting);await sleep(100);
 h.daemon.change(idle);await sleep(100);
 h.daemon.selfTurn();await sleep(settle*1.5);await h.quiet(client);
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
 assert.equal(h.queued(),1,'the restarted poll finds the same turn');
 h.daemon.ownerTurn();h.daemon.finish(waiting);await second.snapshot();
 await until(()=>h.alerts.at(-1)?.preview?.body==='reply of turn 2','OWNER_ALERT_MISSING');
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
