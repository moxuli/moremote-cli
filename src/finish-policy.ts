import type {AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {getAgentWaitingOn} from '@getpaseo/protocol/agent-state-bucket';

// Decision 0006: a turn the owner spoke in alerts when it finishes. A turn the conversation
// started by itself stays silent while it still waits for something, then alerts once.

/** How long nothing must be awaited before a self-started finish counts as the last one. */
export const FINISH_SETTLE_MS=5_000;

export interface Finish{
 /** The turn's identity; absent when the provider does not tag its timeline. */
 turnId?:string;
 finishedAt:number;
 /** Paseo's unread clock. A finish while an earlier one is unread keeps the earlier clock. */
 attentionAt:number;
 /** The directory's clocks prove the owner spoke in this turn. Otherwise its timeline decides. */
 byOwner?:true;
}

export const clock=(value:string|null|undefined)=>{const parsed=Date.parse(value??'');return Number.isSafeInteger(parsed)&&parsed>=0?parsed:null};

/** The turn that ended between two observations of one conversation. */
export function finishedTurn(previous:AgentSnapshotPayload|undefined,agent:AgentSnapshotPayload):(Finish&{turnId:string})|null{
 const turn=previous?.activeTurn,attentionAt=clock(agent.attentionTimestamp);
 if(!turn||agent.activeTurn?.turnId===turn.turnId||!agent.requiresAttention||agent.attentionReason!=='finished'||attentionAt===null)return null;
 const startedAt=clock(turn.startedAt),fresh=startedAt===null||attentionAt>=startedAt;
 // The next turn can already run in the first observation after a finish. An old unread clock
 // then says nothing about how this turn ended.
 if(agent.activeTurn?!fresh:!['idle','closed'].includes(agent.status))return null;
 // Paseo moves this clock only for a person's message, whether it starts or steers a turn.
 const spokeAt=clock((agent.activeTurn?previous:agent).lastUserMessageAt);
 return {turnId:turn.turnId,attentionAt,finishedAt:fresh?attentionAt:clock(agent.updatedAt)??Date.now(),
  ...(startedAt!==null&&spokeAt!==null&&spokeAt>=startedAt?{byOwner:true as const}:{})};
}

/**
 * Whether the conversation will start another turn without its owner: awaited agents,
 * background commands, pull-request watches, a turn about to start, or an active heartbeat.
 * Older daemons omit these facts; nothing is awaited then.
 */
export function awaitsWork(agent:AgentSnapshotPayload){
 return getAgentWaitingOn(agent)>0||(agent.backgroundWork?.heartbeatCount??0)>0||agent.nextTurnPending===true||agent.pendingPermissions.length>0;
}

/** An unread finish with no turn after it; only the one with this unread clock when given. */
export function isUnreadFinish(agent:AgentSnapshotPayload,attentionAt=clock(agent.attentionTimestamp)){
 return !agent.archivedAt&&!agent.activeTurn&&['idle','closed'].includes(agent.status)&&attentionAt!==null
  &&agent.requiresAttention===true&&agent.attentionReason==='finished'&&clock(agent.attentionTimestamp)===attentionAt;
}

/**
 * The owner read the conversation. Paseo also clears the unread mark when it starts a turn, but in
 * the same update that shows the turn, so a mark cleared without a new turn was read.
 */
export function ownerRead(agent:AgentSnapshotPayload,previous?:AgentSnapshotPayload){
 if(agent.requiresAttention||agent.nextTurnPending)return false;
 if(!agent.activeTurn)return ['idle','closed','error'].includes(agent.status);
 return previous?.requiresAttention===true&&previous.activeTurn?.turnId===agent.activeTurn.turnId;
}

export interface TurnEntry{turnId?:string;timestamp:string;item:unknown}

/**
 * Whether the owner spoke in a turn, from its timeline. Undefined when the turn is untagged,
 * missing, or possibly cut by the page.
 */
export function ownerSpokeIn(entries:readonly TurnEntry[],window:{turnId?:string;wholeTurn:boolean;hasOlder:boolean}):boolean|undefined{
 const turn=window.turnId?entries.filter(entry=>entry.turnId?.trim()===window.turnId):[];
 if(turn.some(entry=>(entry.item as {type?:unknown})?.type==='user_message'))return true;
 return !turn.length||turn[0]===entries[0]&&window.hasOlder&&!window.wholeTurn?undefined:false;
}

/** The newest turn of a settled conversation, for a finish seen without its turn. */
export function newestTurn(entries:readonly TurnEntry[],attentionAt:number):{turnId?:string;finishedAt:number}{
 const turnId=entries.at(-1)?.turnId?.trim();
 if(!turnId)return {finishedAt:attentionAt};
 const startedAt=clock(entries.find(entry=>entry.turnId?.trim()===turnId)?.timestamp);
 // An unread clock from before the turn belongs to an earlier finish.
 return {turnId,finishedAt:startedAt!==null&&startedAt>attentionAt?clock(entries.at(-1)?.timestamp)??attentionAt:attentionAt};
}
