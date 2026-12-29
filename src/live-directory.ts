import {isDeepStrictEqual} from 'node:util';
import type {DaemonClient} from '@getpaseo/client/internal/daemon-client';
import type {AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {LiveWorkspaces} from './live-workspaces.js';
import {LIMITS} from './limits.js';

type TurnAnchor = Pick<AgentSnapshotPayload, 'lastUserMessageAt' | 'workspaceId'>;
interface ConfirmedTerminal extends TurnAnchor {
  turnId: string;
  updatedAt: number;
}
interface LiveRow {
  agent: AgentSnapshotPayload;
  /** The last observation of a turn that ended before its result was published. */
  ending?: AgentSnapshotPayload;
  terminal?: ConfirmedTerminal;
  /** Keep the turn ID even when its start is unknown so a skipped turn can retire the previous clock. */
  timing?: NonNullable<AgentSnapshotPayload['activeTurn']>;
}

/** A separately owned local directory. Workspace decoration follows an active phone activity. */
export class LiveDirectory {
  private owner?: ReturnType<DaemonClient['observeAgents']>;
  private detach?: () => void;
  private rows = new Map<string, LiveRow>();
  private ready = false;
  private generation?: string;
  private head = -1;
  private workspaceDirectory:LiveWorkspaces;
  /** `observed` receives every accepted update, with the last observation of the turn before it; null once archived or removed. */
  constructor(private sdk: DaemonClient, private changed:()=>void=()=>{},
    private observed:(agentId:string,agent:AgentSnapshotPayload|null,previous?:AgentSnapshotPayload)=>void=()=>{}) {this.workspaceDirectory=new LiveWorkspaces(sdk)}
  setEnabled(enabled: boolean, enrich: boolean = enabled) {
    if (!enabled) { this.stop(); return; }
    if (this.owner) {this.workspaceDirectory.setEnabled(enrich);return; }
    const owner = this.sdk.observeAgents({page:{limit:100},filter:{includeArchived:false,includeInternal:false},
      sort:[{key:'updated_at',direction:'desc'}],timeout:15000});
    this.owner = owner;
    this.detach = owner.subscribe({
      snapshot: value => {
        if (this.owner !== owner) return;
        this.rows.clear();
        this.generation = value.sync?.generation; this.head = value.sync?.headSeq ?? -1;
        for (const {agent} of value.entries.slice(0,100)) this.rows.set(agent.id, {agent, timing:turnTiming(agent)});
        this.ready = true;
        this.changed();
      },
      update: message => {
        if (this.owner !== owner || !this.ready || message.type !== 'agent_update') return;
        const value = message.payload;
        if (this.generation && value.generation && value.generation !== this.generation) { this.stop(); return; }
        const id = value.kind === 'upsert' ? value.agent.id : value.agentId;
        if (value.seq !== undefined && value.seq <= this.head) return;
        if (value.seq !== undefined) this.head=value.seq;
        if (value.kind === 'remove' || value.agent.archivedAt || value.agent.internal) {
          this.observed(id, null);
          if(this.rows.delete(id))this.changed();
          return;
        }
        let agent = value.agent;
        const row = this.rows.get(id), confirmed = row?.terminal;
        if (confirmed && precedesCompletion(agent, confirmed)) return;
        const previous = row?.agent;
        const before = previous?.activeTurn ? previous : row?.ending ?? previous;
        const ending = !agent.activeTurn && agent.status === 'running' && before?.activeTurn ? before : undefined;
        const terminalAt = terminalTime(agent);
        const completedTurn = terminalAt !== null && previous?.activeTurn && Date.parse(previous.updatedAt) <= Date.parse(agent.updatedAt)
          && afterTurnStart(previous, terminalAt);
        const sameTurn = previous && sameAnchor(previous, agent) && (
          previous.activeTurn?.turnId === agent.activeTurn?.turnId || completedTurn);
        // A title-less terminal upsert can arrive before or after the exact read.
        if (previous && sameTurn && terminalAt !== null && !agent.title?.trim() && previous.title?.trim()
          && (completedTurn || previous.attentionReason === agent.attentionReason && terminalTime(previous) === terminalAt)) {
          agent = {...agent, title:previous.title};
        }
        const needsUpdate=!row||!isDeepStrictEqual(displayState(row.agent),displayState(agent));
        const terminal = confirmed && sameAnchor(agent, confirmed) && !active(agent) ? confirmed : undefined;
        const timing = turnTiming(agent, row);
        if (row && sameTurn) {
          row.agent = agent;
          row.timing = timing;
          row.terminal = terminal;
          row.ending = ending;
        } else {
          this.rows.set(id, {agent, terminal, ending, timing});
        }
        // Keep active and waiting targets before older idle history within the bounded directory.
        if (this.rows.size > 100) {
          const ranked = [...this.rows.values()].sort((a,b) =>
            Number(active(b.agent))-Number(active(a.agent)) || b.agent.updatedAt.localeCompare(a.agent.updatedAt));
          this.rows = new Map(ranked.slice(0,100).map(row => [row.agent.id, row]));
        }
        this.observed(id, agent, before);
        if(needsUpdate)this.changed();
      },
      error: () => { if (this.owner === owner) this.stop(); },
    });
    void owner.ready.catch(() => { if (this.owner === owner) this.stop(); });
    this.workspaceDirectory.setEnabled(enrich);
  }
  // The notification path already verifies an exact terminal snapshot. Use it
  // only while the same live subscription still holds the turn it observed
  // before the read. An upsert can settle that turn before its title is known.
  // A replacement turn, removal or resubscribe wins the race.
  captureTerminalRecovery(agentId:string) {
    const owner = this.owner, row = this.rows.get(agentId), turnId = row?.agent.activeTurn?.turnId;
    if (!owner || !this.ready || !row) return;
    return (completed:AgentSnapshotPayload, kind:'finished'|'error', timestamp:number) => {
      const now = Date.now();
      if (this.owner !== owner || this.rows.get(agentId) !== row
        || completed.id !== agentId || completed.archivedAt || completed.internal || completed.pendingPermissions.length
        || timestamp > now || timestamp + LIMITS.snapshotMs <= now) return;
      const {agent} = row;
      const recoveredTitle = agent.title?.trim() ? undefined : completed.title?.trim();
      if (!active(agent)) {
        if (recoveredTitle && sameAnchor(agent, completed) && agent.attentionReason === kind && terminalTime(agent) === timestamp
          && Date.parse(agent.updatedAt) <= Date.parse(completed.updatedAt)) {
          row.agent = {...agent, title:recoveredTitle};
          this.changed();
        }
        return;
      }
      // Compare snapshot versions to each other. Paseo stamps attention separately.
      if (!turnId) return;
      const evidence = {turnId, updatedAt:Date.parse(completed.updatedAt),
        lastUserMessageAt:completed.lastUserMessageAt, workspaceId:completed.workspaceId};
      if (!precedesCompletion(agent, evidence) || !afterTurnStart(agent, timestamp)) return;
      row.terminal = evidence;
      row.agent = {...agent, title:recoveredTitle || agent.title, status:completed.status,
        activeTurn:null, pendingPermissions:completed.pendingPermissions,
        requiresAttention:true, attentionReason:kind, attentionTimestamp:completed.attentionTimestamp, updatedAt:completed.updatedAt};
      this.changed();
    };
  }
  agent(agentId:string): AgentSnapshotPayload | undefined { return this.rows.get(agentId)?.agent; }
  snapshot(): (AgentSnapshotPayload & {lastTurn?:NonNullable<AgentSnapshotPayload['activeTurn']>})[] | null {
    return this.ready ? structuredClone([...this.rows.values()].map(({agent,timing}) =>
      timing && timing.startedAt !== agent.activeTurn?.startedAt ? {...agent, lastTurn:timing} : agent)) : null;
  }
  workspaces(){return this.workspaceDirectory.snapshot()}
  requestWorkspace(id:string){this.workspaceDirectory.request(id)}
  stop() {
    this.workspaceDirectory.stop();
    const owner = this.owner; this.owner = undefined; this.detach?.(); this.detach = undefined;
    this.rows.clear(); this.ready = false; this.generation = undefined; this.head = -1;
    void owner?.release().catch(()=>{});
  }
}
function displayState(agent:AgentSnapshotPayload){
  return [agent.status,agent.title,agent.workspaceId,agent.lastUserMessageAt,agent.activeTurn?.turnId,
    agent.requiresAttention,agent.attentionReason,agent.attentionTimestamp,
    (agent.pendingPermissions??[]).map(request=>[request.id,request.kind])];
}
function active(agent: AgentSnapshotPayload) { return !!agent.activeTurn || agent.pendingPermissions.length > 0 || ['running','initializing'].includes(agent.status); }

function turnTiming(agent: AgentSnapshotPayload, previous?: LiveRow) {
  const turn = agent.activeTurn;
  // Without a turn ID only an unchanged anchor can link a settling finish.
  if (!turn) return previous && sameAnchor(previous.agent, agent) ? previous.timing : undefined;
  // Steering changes the last message, but not the start of the running turn.
  if (previous?.timing?.turnId === turn.turnId && previous.timing.startedAt) return previous.timing;
  const start = Date.parse(turn.startedAt ?? '');
  return start >= 0 && start <= Date.now() ? turn : { turnId: turn.turnId, startedAt: null };
}

function sameAnchor(left:TurnAnchor, right:TurnAnchor) {
  return left.lastUserMessageAt === right.lastUserMessageAt && left.workspaceId === right.workspaceId;
}

function terminalTime(agent:AgentSnapshotPayload) {
  const terminal = agent.attentionReason === 'finished' && ['idle','closed'].includes(agent.status)
    || agent.attentionReason === 'error' && agent.status === 'error';
  if (!terminal || active(agent)) return null;
  const timestamp = Date.parse(agent.attentionTimestamp ?? '');
  return Number.isFinite(timestamp) ? timestamp : null;
}

function afterTurnStart(agent:AgentSnapshotPayload, timestamp:number) {
  const startedAt = agent.activeTurn?.startedAt, lastUserAt = agent.lastUserMessageAt;
  return (!startedAt || Date.parse(startedAt) < timestamp) && (!lastUserAt || Date.parse(lastUserAt) < timestamp);
}

function precedesCompletion(agent:AgentSnapshotPayload, evidence:ConfirmedTerminal) {
  return agent.activeTurn?.turnId === evidence.turnId && sameAnchor(agent, evidence)
    && Date.parse(agent.updatedAt) < evidence.updatedAt;
}
