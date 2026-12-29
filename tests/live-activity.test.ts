import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { webcrypto } from 'node:crypto';
import { OperationJournal } from '../src/journal.ts';
import { CloudClient } from '../src/cloud-client.ts';
import { LiveDirectory } from '../src/live-directory.ts';
import { publishEvents } from '../src/event-publication.ts';
import { sealEnvelope, decode, presenceTopic } from '../src/crypto.ts';
import { LiveActivityPublisher, liveObservation, type LiveAgent } from '../src/live-activity.ts';

const pair = { pairId: '11111111-1111-4111-8111-111111111111', rootKey: Buffer.alloc(32, 7).toString('base64url'), active: true,
  hostToken: 'synthetic', daemonServerId: 'synthetic-daemon' };
const key = Buffer.alloc(32, 9);
const subscriptionId = '22222222-2222-4222-8222-222222222222';
const generation = '33333333-3333-4333-8333-333333333333';
const registrationId = '44444444-4444-4444-8444-444444444444';
const agent: LiveAgent = { id: 'synthetic-agent', title: '登录修复', status: 'running', pendingPermissions: [],
  createdAt: new Date(100).toISOString(), lastUserMessageAt: new Date(1000).toISOString(), activeTurn: { turnId: 'turn-one', startedAt: new Date(1000).toISOString() } };
async function interest(now = 1000, titleHints?: unknown) {
  return { registrationId, interest: await sealEnvelope(decode(pair.rootKey, 32), { version: 1, pairId: pair.pairId,
    id: subscriptionId, channel: 'activityInterest', issuedAt: now, expiresAt: now + 28_800_000 },
  { version: 2, subscriptionId, generation, hostID: 'saved-host', hostLifetime: '55555555-5555-4555-8555-555555555555',
    daemonServerId: pair.daemonServerId, displayKey: key.toString('base64url'), createdAt: now, deadline: now + 28_800_000,
    hostName: '工作站', ...(titleHints === undefined ? {} : { titleHints }) }) };
}
async function openDisplay(envelope: any) {
  const k = await webcrypto.subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
  const aad = Buffer.from(JSON.stringify([1, envelope.pairId, envelope.id, envelope.channel, envelope.issuedAt, envelope.expiresAt]));
  return JSON.parse(Buffer.from(await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(envelope.nonce, 12), additionalData: aad }, k, decode(envelope.ciphertext))).toString());
}
async function fixture(body: (publisher: LiveActivityPublisher, path: string, journal: OperationJournal) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'moremote-live-')), path = join(root, 'journal.sqlite');
  const journal = new OperationJournal(path);
  try { await body(new LiveActivityPublisher(journal), path, journal); }
  finally { journal.close(); await rm(root, { recursive: true, force: true }); }
}

test('activity-only key exposes a current private route to the phone, never labels or official IDs to cloud', async () => {
  await fixture(async publisher => {
    const info = await interest();
    const value = await publisher.prepare(pair, info, { daemonServerId: pair.daemonServerId, hostName: 'machine', agents: [agent, { ...agent, id: 'managed-child', labels: { 'paseo.parent-agent-id': agent.id } }] }, 1100);
    assert.ok(value); assert.equal(value.candidates.length, 1, 'managed child tasks never become separate conversations'); assert.equal(value.candidates[0].phase, 'running');
    assert.equal(value.candidates[0].topic, await presenceTopic(decode(pair.rootKey, 32), pair.pairId, agent.id));
    const text = JSON.stringify(value);
    for (const secret of ['登录修复', '工作站', 'saved-host', 'synthetic-agent', key.toString('base64url')]) assert.ok(!text.includes(secret));
    const decoded = await openDisplay(value.candidates[0].payload);
    assert.equal(decoded.generation, generation); assert.equal(decoded.hostID, 'saved-host');
    assert.equal(decoded.state.agentId, agent.id); assert.equal(decoded.state.title, agent.title);
    assert.equal(decoded.state.hostName, '工作站'); assert.equal(decoded.state.phase, 'running');
  });
});

test('semantic equality does not poll Worker; unknown retries survive a new publisher and keep exact bytes', async () => {
  await fixture(async (publisher, path) => {
    const info = await interest(), snapshot = { daemonServerId: pair.daemonServerId, hostName: 'machine', agents: [agent] };
    const first = await publisher.prepare(pair, info, snapshot, 1100); assert.ok(first);
    const secondConnection = new OperationJournal(path);
    try {
      const restarted = new LiveActivityPublisher(secondConnection);
      assert.deepEqual(await restarted.prepare(pair, info, { ...snapshot, agents: [{ ...agent, title: 'new title' }] }, 1200), first);
      restarted.acknowledge(pair.pairId, registrationId, first.sequence);
      const updated = await restarted.prepare(pair, info, { ...snapshot, agents: [{ ...agent, title: 'new title' }] }, 1300); assert.ok(updated);
      assert.ok(updated.sequence > first.sequence); restarted.acknowledge(pair.pairId, registrationId, updated.sequence);
      assert.equal(await restarted.prepare(pair, info, { ...snapshot, agents: [{ ...agent, title: 'new title' }] }, 1400), undefined);
    } finally { secondConnection.close(); }
  });
});

test('pending questions override running flags and retain the same turn on completion', async () => {
  await fixture(async publisher => {
    const info = await interest(), snapshot = { daemonServerId: pair.daemonServerId, hostName: 'machine', agents: [agent] };
    const running = await publisher.prepare(pair, info, snapshot, 1100); assert.ok(running);
    publisher.acknowledge(pair.pairId, registrationId, running.sequence);
    const waiting = await publisher.prepare(pair, info, { ...snapshot, agents: [{ ...agent, pendingPermissions: [{ id: 'q', kind: 'question' }] }] }, 1200); assert.ok(waiting);
    assert.equal(waiting.candidates[0].phase, 'waiting'); assert.ok(waiting.candidates[0].eventId);
    assert.equal(waiting.candidates[0].cycle, running.candidates[0].cycle);
    publisher.acknowledge(pair.pairId, registrationId, waiting.sequence);
    const finished = await publisher.prepare(pair, info, { ...snapshot, agents: [{ ...agent, status: 'idle', activeTurn: null,
      requiresAttention: true, attentionReason: 'finished', attentionTimestamp: new Date(1300).toISOString() }] }, 1400); assert.ok(finished);
    assert.equal(finished.candidates[0].phase, 'finished');
    assert.equal(finished.candidates[0].cycle, running.candidates[0].cycle);
  });
});

test('a quiet finish shows as finished without an alert, and its release is a new publication', async () => {
  await fixture(async publisher => {
    const done = { ...agent, status: 'idle', activeTurn: null, requiresAttention: true, attentionReason: 'finished', attentionTimestamp: new Date(1050).toISOString() };
    const snapshot = (quietFinish: boolean) => ({ daemonServerId: pair.daemonServerId, hostName: 'machine', agents: [{ ...done, quietFinish }] });
    const info = await interest(), quiet = await publisher.prepare(pair, info, snapshot(true), 1100);
    assert.equal(quiet?.candidates[0].phase, 'finished'); assert.equal(quiet?.candidates[0].eventId, undefined);
    publisher.acknowledge(pair.pairId, registrationId, quiet!.sequence);
    assert.notEqual(liveObservation(snapshot(true), 1100)?.key, liveObservation(snapshot(false), 1100)?.key);
    assert.ok((await publisher.prepare(pair, info, snapshot(false), 1200))?.candidates[0].eventId);
  });
});

test('a finish still being decided stays running, so its release is a transition the relay announces', async () => {
  await fixture(async publisher => {
    const info = await interest(), source = (value: LiveAgent) => ({ daemonServerId: pair.daemonServerId, hostName: 'machine', agents: [value] });
    const done = { ...agent, status: 'idle', activeTurn: null, requiresAttention: true, attentionReason: 'finished', attentionTimestamp: new Date(1050).toISOString() };
    const running = await publisher.prepare(pair, info, source(agent), 1040);
    publisher.acknowledge(pair.pairId, registrationId, running!.sequence);
    assert.equal(await publisher.prepare(pair, info, source({ ...done, finishSettling: true }), 1100), undefined, 'nothing to publish yet');
    const finished = await publisher.prepare(pair, info, source(done), 1200);
    assert.equal(finished?.candidates[0].phase, 'finished'); assert.ok(finished?.candidates[0].eventId);
    assert.equal(finished?.candidates[0].cycle, running?.candidates[0].cycle);
    publisher.acknowledge(pair.pairId, registrationId, finished!.sequence);
    // After a silent finish the wait shows as running again, briefly.
    const settling = await publisher.prepare(pair, info, source({ ...done, finishSettling: true }), 1300);
    assert.equal(settling?.candidates[0].phase, 'running'); assert.equal(settling?.candidates[0].eventId, undefined);
  });
});

test('wrong daemon, expired interest and revoked pairing cannot produce activity updates', async () => {
  await fixture(async publisher => {
    const info = await interest(), snapshot = { daemonServerId: 'different', hostName: 'machine', agents: [agent] };
    await assert.rejects(publisher.prepare(pair, info, snapshot, 1100));
    await assert.rejects(publisher.prepare(pair, info, { ...snapshot, daemonServerId: pair.daemonServerId }, 28_801_000));
    await assert.rejects(publisher.prepare({ ...pair, active: false }, info, { ...snapshot, daemonServerId: pair.daemonServerId }, 1100));
  });
});

test('phone creation clocks use the same bounded skew tolerance as the authenticated envelope',async()=>{
 await fixture(async publisher=>{
  const value=await publisher.prepare(pair,await interest(2100),{daemonServerId:pair.daemonServerId,hostName:'machine',agents:[agent]},1100);
  assert.ok(value);
  await assert.rejects(publisher.prepare(pair,await interest(122000),{daemonServerId:pair.daemonServerId,hostName:'machine',agents:[agent]},1100));
 });
});

test('exact phone title provenance resolves fresh official names without freezing or guessing workspace ownership', async () => {
 await fixture(async publisher => {
  const hints = [{agentId:agent.id,workspaceId:'workspace-one',source:'workspace'}];
  const info = await interest(1000,hints);
  const snapshot = {daemonServerId:pair.daemonServerId,hostName:'machine',agents:[{...agent,workspaceId:'workspace-one'}],
   workspaces:[{id:'workspace-one',title:'Renamed workspace'}]};
  const first = await publisher.prepare(pair,info,snapshot,1100);assert.ok(first);
  assert.equal((await openDisplay(first.candidates[0].payload)).state.title,'Renamed workspace');
  publisher.acknowledge(pair.pairId,registrationId,first.sequence);
  const changed = await publisher.prepare(pair,info,{...snapshot,workspaces:[{id:'workspace-one',title:'New remote name'}]},1200);assert.ok(changed);
  assert.equal((await openDisplay(changed.candidates[0].payload)).state.title,'New remote name');
  publisher.acknowledge(pair.pairId,registrationId,changed.sequence);
  assert.equal(await publisher.prepare(pair,info,{...snapshot,workspaces:[{id:'workspace-one',title:'New remote name'}]},1300),undefined);
  for (const [caseHints,agents] of [
   [undefined,snapshot.agents],
   [[{...hints[0],source:'conversation'}],[{...snapshot.agents[0],title:'Fresh provider rename'}]],
   [[{...hints[0],workspaceId:'another-workspace'}],snapshot.agents],
   [hints,[...snapshot.agents,{...snapshot.agents[0],id:'sibling',archivedAt:'2026-01-01'}]],
  ] as const) {
   await fixture(async isolated => {
    const value = await isolated.prepare(pair,await interest(1000,caseHints),{...snapshot,agents:[...agents]},1400);assert.ok(value);
    const candidate = value.candidates.find(row=>row.topic===first.candidates[0].topic)!;
    assert.equal((await openDisplay(candidate.payload)).state.title,agents[0].title);
   });
  }
 });
});

test('title hints reject unknown fields, duplicates, invalid sources and count/UTF-8 overflow before publication', async () => {
 await fixture(async publisher => {
  const hint={agentId:agent.id,workspaceId:'workspace-one',source:'workspace'};
  const invalid:unknown[]=[null,{},[{...hint,title:'never accept cached text'}],[{...hint,source:'guess'}],[{...hint,source:['workspace']}],[hint,hint],
   [{...hint,agentId:''}],[{...hint,workspaceId:'bad/id'}],Array.from({length:33},(_,i)=>({...hint,agentId:'agent-'+i})),
   Array.from({length:16},(_,i)=>({...hint,agentId:'agent-'+i,workspaceId:'名'.repeat(100)}))];
  for(const titleHints of invalid) await assert.rejects(publisher.prepare(pair,await interest(1000,titleHints),
   {daemonServerId:pair.daemonServerId,hostName:'machine',agents:[agent]},1100));
 });
});

test('missing workspace metadata uses a generic title and later recovers the verified title',async()=>{
 await fixture(async publisher=>{
  const info=await interest(1000,[{agentId:agent.id,workspaceId:'workspace-one',source:'workspace'}]);
  const requested:string[]=[];
  const snapshot={daemonServerId:pair.daemonServerId,hostName:'machine',agents:[{...agent,workspaceId:'workspace-one'}],
   workspaces:[],requestWorkspace:(id:string)=>{requested.push(id)}};
  const generic=await publisher.prepare(pair,info,snapshot,1100);assert.ok(generic);
  assert.deepEqual(requested,['workspace-one']);
  assert.equal((await openDisplay(generic.candidates[0].payload)).state.title,'会话');
  assert.equal(generic.candidates[0].phase,'running');
  const recovered={...snapshot,workspaces:[{id:'workspace-one',title:'Confirmed name'}]};
  assert.deepEqual(await publisher.prepare(pair,info,recovered,1200),generic,'unacknowledged bytes remain immutable');
  publisher.acknowledge(pair.pairId,registrationId,generic.sequence);
  const named=await publisher.prepare(pair,info,recovered,1300);assert.ok(named);
  assert.equal((await openDisplay(named.candidates[0].payload)).state.title,'Confirmed name');
  assert.equal(named.candidates[0].cycle,generic.candidates[0].cycle);
  publisher.acknowledge(pair.pairId,registrationId,named.sequence);
  assert.equal(await publisher.prepare(pair,info,recovered,1400),undefined);
  const cleared=await publisher.prepare(pair,info,{...snapshot,workspaces:[{id:'workspace-one',title:null}]},1500);assert.ok(cleared);
  assert.equal((await openDisplay(cleared.candidates[0].payload)).state.title,agent.title);
 });
});

test('the first terminal contribution names the conversation while workspace metadata is unavailable',async()=>{
 await fixture(async publisher=>{
  const workspaceId='workspace-one';
  const info=await interest(1000,[{agentId:agent.id,workspaceId,source:'workspace'}]);
  const snapshot={daemonServerId:pair.daemonServerId,hostName:'machine',workspaces:[],
   agents:[{...agent,workspaceId,status:'idle',activeTurn:null,requiresAttention:true,
    attentionReason:'finished',attentionTimestamp:new Date(1300).toISOString()}]};
  const finished=await publisher.prepare(pair,info,snapshot,1400);assert.ok(finished);
  const [candidate]=finished.candidates;
  const display=await openDisplay(candidate.payload);
  assert.equal(display.state.phase,'finished');
  assert.equal(display.state.agentId,agent.id);
  assert.equal(display.state.title,agent.title);
  publisher.acknowledge(pair.pairId,registrationId,finished.sequence);

  const renamed=await publisher.prepare(pair,info,{...snapshot,workspaces:[{id:workspaceId,title:'Verified workspace'}]},1500);assert.ok(renamed);
  assert.equal((await openDisplay(renamed.candidates[0].payload)).state.title,'Verified workspace');
  assert.equal(renamed.candidates[0].eventId,candidate.eventId,'title recovery does not create another completion');

  publisher.acknowledge(pair.pairId,registrationId,renamed.sequence);
  const unnamed=await publisher.prepare(pair,info,{...snapshot,agents:[{...snapshot.agents[0],title:'  '}]},1600);assert.ok(unnamed);
  assert.equal((await openDisplay(unnamed.candidates[0].payload)).state.title,'会话');
 });
});

test('the start of a turn travels along and never causes a publication by itself', async () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const turn = (startedAt: number | null, extra: Partial<LiveAgent> = {}): LiveAgent =>
    ({ ...agent, activeTurn: { turnId: 'turn-one', startedAt: startedAt === null ? null : at(startedAt) }, ...extra });
  const gone = { activeTurn: null, finishSettling: true };
  const sequence: { now: number; agent: LiveAgent }[] = [
    { now: 1100, agent: turn(null) },
    { now: 1200, agent: turn(1050) },                                              // arrives late
    { now: 1300, agent: turn(1090) },                                              // changes
    { now: 1400, agent: { ...agent, ...gone } },                                   // disappears while the finish settles
    { now: 1500, agent: { ...agent, ...gone, title: '新标题' } },                   // something shown really changes, the start is not told again
    { now: 1600, agent: turn(1400, { title: '新标题' }) },
    { now: 1700, agent: { ...agent, title: '新标题', ...gone } },
    { now: 1800, agent: { ...agent, title: '更新的标题', ...gone } },
    { now: 1900, agent: turn(1050, { title: '更新的标题', pendingPermissions: [{ id: 'q', kind: 'question' }] }) },
    { now: 2000, agent: { ...agent, title: '更新的标题', lastUserMessageAt: at(1950), activeTurn: { turnId: 'turn-two', startedAt: at(1960) } } },
  ];
  const play = async (steps: typeof sequence) => {
    const sent: { now: number; start: number | null }[] = [];
    await fixture(async publisher => {
      const info = await interest();
      for (const step of steps) {
        const value = await publisher.prepare(pair, info, { daemonServerId: pair.daemonServerId, hostName: 'machine', agents: [step.agent] }, step.now);
        if (!value) continue;
        publisher.acknowledge(pair.pairId, registrationId, value.sequence);
        const { state } = await openDisplay(value.candidates[0].payload);
        assert.ok(state.startedAt === null || state.startedAt <= state.measuredAt);
        sent.push({ now: step.now, start: state.startedAt });
      }
    });
    return sent;
  };
  const withStarts = await play(sequence);
  const without = await play(sequence.map(step => ({ ...step,
    agent: { ...step.agent, activeTurn: step.agent.activeTurn && { ...step.agent.activeTurn, startedAt: null } } })));
  assert.deepEqual(withStarts.map(item => item.now), without.map(item => item.now), 'as many publications as without any start');
  assert.deepEqual(withStarts, [
    { now: 1100, start: null }, { now: 1500, start: 1050 },
    { now: 1800, start: 1050 },                                                    // the first known start of the cycle, the turn itself is gone
    { now: 1900, start: null }, { now: 2000, start: 1960 },                        // a waiting question shows no clock; a new turn has its own
  ]);
});

test('a start the publisher was never woken for comes along once its turn is gone', async () => {
  await fixture(async publisher => {
    const info = await interest(), snapshot = { daemonServerId: pair.daemonServerId, hostName: 'machine' };
    const running = { ...agent, activeTurn: { turnId: 'turn-one', startedAt: null } };
    const settling = { ...agent, activeTurn: null, finishSettling: true, title: 'new' };
    const started = async (turnId: string) => {
      const first = await publisher.prepare(pair, info, { ...snapshot, agents: [running] }, 1100); assert.ok(first);
      publisher.acknowledge(pair.pairId, registrationId, first.sequence);
      const next = await publisher.prepare(pair, info,
        { ...snapshot, agents: [{ ...settling, lastTurn: { turnId, startedAt: new Date(1050).toISOString() } }] }, 1200); assert.ok(next);
      return (await openDisplay(next.candidates[0].payload)).state.startedAt;
    };
    assert.equal(await started('turn-one'), 1050);
  });
  await fixture(async publisher => {
    const info = await interest(), snapshot = { daemonServerId: pair.daemonServerId, hostName: 'machine' };
    const first = await publisher.prepare(pair, info, { ...snapshot, agents: [{ ...agent, activeTurn: { turnId: 'turn-one', startedAt: null } }] }, 1100); assert.ok(first);
    publisher.acknowledge(pair.pairId, registrationId, first.sequence);
    const other = await publisher.prepare(pair, info, { ...snapshot, agents: [{ ...agent, activeTurn: null, finishSettling: true, title: 'new',
      lastTurn: { turnId: 'turn-two', startedAt: new Date(1050).toISOString() } }] }, 1200); assert.ok(other);
    assert.equal((await openDisplay(other.candidates[0].payload)).state.startedAt, null, 'the start of another turn is not borrowed');
  });
});

test('a start the turn told once and then no longer comes along with the next publication', async () => {
  const at = (ms: number) => new Date(ms).toISOString();
  for (const [name, extra, start] of [
    ['the same turn', { lastTurn: { turnId: 'turn-one', startedAt: at(1050) } }, 1050],
    ['with one more message of the owner', { lastTurn: { turnId: 'turn-one', startedAt: at(1050) }, lastUserMessageAt: at(1150) }, 1050],
    ['another turn', { lastTurn: { turnId: 'turn-two', startedAt: at(1050) } }, null],
  ] as const) await fixture(async publisher => {
    const info = await interest(), snapshot = { daemonServerId: pair.daemonServerId, hostName: 'machine' };
    const running = { ...agent, activeTurn: { turnId: 'turn-one', startedAt: null } };
    const first = await publisher.prepare(pair, info, { ...snapshot, agents: [running] }, 1100); assert.ok(first);
    publisher.acknowledge(pair.pairId, registrationId, first.sequence);
    assert.equal(await publisher.prepare(pair, info, { ...snapshot, agents: [{ ...running, lastTurn: extra.lastTurn }] }, 1160), undefined, 'a start sends nothing');
    const next = await publisher.prepare(pair, info, { ...snapshot, agents: [{ ...running, title: 'new', ...extra }] }, 1200); assert.ok(next, name);
    assert.equal((await openDisplay(next.candidates[0].payload)).state.startedAt, start, name);
  });
});

test('a known start stays when the owner adds a message to the running turn', async () => {
  await fixture(async publisher => {
    const info = await interest(), snapshot = { daemonServerId: pair.daemonServerId, hostName: 'machine' };
    const first = await publisher.prepare(pair, info, { ...snapshot, agents: [agent] }, 1100); assert.ok(first);
    publisher.acknowledge(pair.pairId, registrationId, first.sequence);
    const later = { ...agent, lastUserMessageAt: new Date(1150).toISOString(), activeTurn: { turnId: 'turn-one', startedAt: new Date(1150).toISOString() } };
    const next = await publisher.prepare(pair, info, { ...snapshot, agents: [later] }, 1200); assert.ok(next);
    assert.equal((await openDisplay(next.candidates[0].payload)).state.startedAt, 1000);
  });
});

test('a start from the future is not believed, and records without a start still continue their cycle', async () => {
  await fixture(async (publisher, path) => {
    const info = await interest(), snapshot = { daemonServerId: pair.daemonServerId, hostName: 'machine' };
    const early = { ...agent, activeTurn: { turnId: 'turn-one', startedAt: new Date(9_000).toISOString() } };
    const first = await publisher.prepare(pair, info, { ...snapshot, agents: [early] }, 1100); assert.ok(first);
    assert.equal((await openDisplay(first.candidates[0].payload)).state.startedAt, null);
    publisher.acknowledge(pair.pairId, registrationId, first.sequence);
    // What an installed companion has written: a cycle without a start.
    const journal = new OperationJournal(path);
    try {
      const stored = journal.livePublication<any>(pair.pairId);
      assert.ok(!('startedAt' in stored.cycles[agent.id]));
      const restarted = new LiveActivityPublisher(journal);
      assert.equal(await restarted.prepare(pair, info, { ...snapshot, agents: [agent] }, 1200), undefined, 'an update of the companion sends nothing');
      const next = await restarted.prepare(pair, info, { ...snapshot, agents: [{ ...agent, title: 'new' }] }, 1300); assert.ok(next);
      assert.equal(next.candidates[0].cycle, first.candidates[0].cycle);
      assert.equal((await openDisplay(next.candidates[0].payload)).state.startedAt, 1000);
    } finally { journal.close(); }
  });
});

test('late turn starts survive steering through the directory and publication gate without extra requests', async t => {
  const base = 1_800_000_000_000;
  const at = (offset: number) => new Date(base + offset).toISOString();
  let now = base;
  t.mock.method(Date, 'now', () => now);

  async function play(timed: boolean) {
    const posts: { offset: number; body: string }[] = [];
    await fixture(async (publisher, path, journal) => {
      now = base;
      const cloud = new CloudClient('https://example.test', pair.pairId, pair.hostToken, false, async (url, init) => {
        assert.equal(init?.method, 'POST');
        assert.ok(String(url).endsWith('/events'));
        posts.push({ offset: now - base, body: String(init.body) });
        if (posts.length === 2) throw Error('LOST_ACK');
        return Response.json({ ok: true, attention: [], activity: { accepted: true } },
          { headers: { 'x-moremote-live-activity': '2' } });
      });
      cloud.liveActivityV2 = true;
      cloud.liveActivityInterest = await interest(base);
      let observer: any, wakes = 0, sent: string | undefined;
      const sdk = { observeAgents: () => ({ ready: Promise.resolve(), async release() {},
        subscribe(value: any) { observer = value; return () => {}; } }) };
      const directory = new LiveDirectory(sdk as any, () => { wakes++; });
      directory.setEnabled(true, false);
      const running = (turnId: string, startedAt: string | null, user = 0) => ({
        ...agent, lastUserMessageAt: at(user), activeTurn: { turnId, startedAt: timed ? startedAt : null },
      });
      async function cycle(offset: number, row?: LiveAgent) {
        now = base + offset;
        if (row) observer.update({ type: 'agent_update', payload: { kind: 'upsert',
          agent: { ...row, updatedAt: at(offset) }, seq: offset } });
        const snapshot = { daemonServerId: pair.daemonServerId, hostName: 'machine', agents: directory.snapshot()! };
        const observation = liveObservation(snapshot)!;
        const due = publisher.needsPublication(pair.pairId, registrationId, observation, sent);
        if (offset >= 10 && offset <= 40) assert.equal(due, false, 'timing alone never reaches the publisher');
        if (!due) return;
        const recovering = publisher.hasUnacknowledged(pair.pairId, registrationId);
        await publishEvents(pair, cloud, journal, publisher, snapshot, true);
        if (!recovering) sent = observation.key;
      }

      observer.snapshot({ entries: [{ agent: running('one', null) }] });
      await cycle(0);
      assert.ok(!('startedAt' in journal.livePublication<any>(pair.pairId).cycles[agent.id]));
      publisher = new LiveActivityPublisher(journal);
      sent = undefined;
      await cycle(1); // Replay the unchanged observation against an older journal without a start.
      await cycle(10, running('one', 'invalid'));
      await cycle(20, running('one', at(90_000)));
      await cycle(30, running('one', at(5)));
      await cycle(40, running('one', at(25)));
      assert.equal(wakes, 1);
      assert.equal(posts.length, 1);
      await assert.rejects(cycle(50, running('one', null, 45)), /LOST_ACK/);
      const reopened = new OperationJournal(path);
      try {
        publisher = new LiveActivityPublisher(reopened);
        journal = reopened;
        sent = undefined;
        observer.snapshot({ entries: [{ agent: running('one', null, 45) }] });
        await cycle(60);
        assert.equal(posts[2].body, posts[1].body, 'retry the exact bytes after restart');
        await cycle(70);
        await cycle(480_049);
        await cycle(480_050);
        await cycle(480_060, running('two', null, 45));
        await cycle(480_070, running('two', at(480_055), 45));
        await cycle(480_080, running('two', at(480_075), 480_075));
        await cycle(480_090, { ...running('two', null, 480_075), status: 'idle', activeTurn: null,
          requiresAttention: true, attentionReason: 'finished', attentionTimestamp: at(480_085) });
      } finally { reopened.close(); directory.stop(); }
    });
    return Promise.all(posts.map(async ({ offset, body }) => {
      const { activity } = JSON.parse(body);
      const { state } = await openDisplay(activity.candidates[0].payload);
      return [offset, activity.sequence, state.phase, state.startedAt];
    }));
  }
  const timed = await play(true);
  assert.deepEqual(await play(false), timed.map(([offset, sequence, phase]) => [offset, sequence, phase, null]));
  assert.deepEqual(timed, [
    [0, 1, 'running', null], [50, 2, 'running', base + 5], [60, 2, 'running', base + 5],
    [480_050, 3, 'running', base + 5], [480_060, 4, 'running', null],
    [480_080, 5, 'running', base + 480_055], [480_090, 6, 'finished', null],
  ]);
});

for (const settling of [false, true]) for (const start of [1150, null]) {
  test(`unsampled automatic turn never inherits the previous clock (settling=${settling}, start=${start})`, async t => {
    let now = 1100;
    t.mock.method(Date, 'now', () => now);
    await fixture(async (publisher, _, journal) => {
      const posts: string[] = [];
      const cloud = new CloudClient('https://example.test', pair.pairId, pair.hostToken, false, async (_, init) => {
        posts.push(String(init?.body));
        if (posts.length === 2) throw Error('LOST_ACK');
        return Response.json({ ok: true, attention: [], activity: { accepted: true } },
          { headers: { 'x-moremote-live-activity': '2' } });
      });
      cloud.liveActivityV2 = true;
      cloud.liveActivityInterest = await interest();
      let observer: any, sent: string | undefined;
      const sdk = { observeAgents: () => ({ ready: Promise.resolve(), async release() {},
        subscribe(value: any) { observer = value; return () => {}; } }) };
      const directory = new LiveDirectory(sdk as any);
      directory.setEnabled(true, false);
      t.after(() => directory.stop());
      const update = (row: LiveAgent) => observer.update({ type: 'agent_update', payload: {
        kind: 'upsert', agent: { ...row, updatedAt: new Date(now).toISOString() }, seq: now } });
      async function sample() {
        const snapshot = { daemonServerId: pair.daemonServerId, hostName: 'machine', agents: directory.snapshot()! };
        const observation = liveObservation(snapshot)!;
        if (!publisher.needsPublication(pair.pairId, registrationId, observation, sent)) return;
        const recovering = publisher.hasUnacknowledged(pair.pairId, registrationId);
        await publishEvents(pair, cloud, journal, publisher, snapshot, true);
        if (!recovering) sent = observation.key;
      }

      observer.snapshot({ entries: [{ agent }] });
      await sample();
      now = 1200;
      update({ ...agent, activeTurn: { turnId: 'turn-two', startedAt: start === null ? null : new Date(start).toISOString() } });
      // Only the directory saw turn two running. No user message separates these turns.
      now = 1300;
      const gone = { ...agent, activeTurn: null, status: settling ? 'idle' : 'running', finishSettling: settling };
      update(gone);
      assert.equal(directory.snapshot()![0].lastTurn?.turnId, 'turn-two');
      if (settling) {
        now = 1400;
        update({ ...gone, title: 'Renamed' });
      } else {
        await sample();
        assert.equal(posts.length, 1, 'the clock alone cannot cause a request');
        publisher = new LiveActivityPublisher(journal);
        observer.snapshot({ entries: [{ agent: gone }] }); // No directory hint survives this refresh.
        now = 481_100;
      }
      await assert.rejects(sample(), /LOST_ACK/);
      now++;
      await sample();
      await sample();
      assert.equal(posts.length, 3);
      assert.equal(posts[2], posts[1], 'retry the exact original request');
      const candidates = posts.map(body => JSON.parse(body).activity.candidates[0]);
      assert.ok(candidates.every(row => row.cycle === candidates[0].cycle && row.phase === 'running'));
      const starts = await Promise.all(candidates.map(async row => (await openDisplay(row.payload)).state.startedAt));
      assert.deepEqual(starts, [1000, null, null], 'a conflicting turn invalidates the clock, including on retry');
    });
  });
}
