import type {AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {getAgentWaitingOn} from '@getpaseo/protocol/agent-state-bucket';

// Decision 0006: a turn the owner spoke in alerts when it finishes. A turn the conversation
// started by itself stays silent while it still waits for something, then alerts once.

/** How long nothing must be awaited before a self-started finish counts as the last one. */
export const FINISH_SETTLE_MS=5_000;

/** A turn whose end was observed. */
export interface FinishedTurn{
 /** Absent when only the finished conversation was seen, not its turn. */
 turnId?:string;
 /** When this turn finished; also the identity of its alert. */
 timestamp:number;
 /** Paseo's unread clock. A finish while an earlier one is unread keeps the earlier clock. */
 attentionAt:number;
 /** Whether the owner spoke in this turn; undefined when that is not in evidence. */
 byOwner:boolean|undefined;
 /** Released from a hold: nothing is awaited any more. */
 settled?:true;
}

const clock=(value:string|null|undefined)=>{const parsed=Date.parse(value??'');return Number.isSafeInteger(parsed)&&parsed>=0?parsed:null};

/** The turn that ended between two observations of one conversation. */
export function finishedTurn(previous:AgentSnapshotPayload|undefined,agent:AgentSnapshotPayload):FinishedTurn|null{
 const turn=previous?.activeTurn,attentionAt=clock(agent.attentionTimestamp);
 if(!turn||agent.activeTurn?.turnId===turn.turnId||!agent.requiresAttention||agent.attentionReason!=='finished'||attentionAt===null)return null;
 const startedAt=clock(turn.startedAt),fresh=startedAt===null||attentionAt>=startedAt;
 // The next turn can already run in the first observation after a finish. An old unread clock
 // then says nothing about how this turn ended.
 if(agent.activeTurn?!fresh:!['idle','closed'].includes(agent.status))return null;
 // Paseo moves this clock only for a person's message, whether it starts or steers a turn.
 const spokeAt=clock((agent.activeTurn?previous:agent).lastUserMessageAt);
 return {turnId:turn.turnId,attentionAt,timestamp:fresh?attentionAt:clock(agent.updatedAt)??Date.now(),
  byOwner:startedAt===null?undefined:spokeAt!==null&&spokeAt>=startedAt};
}

/**
 * Whether the conversation will start another turn without its owner: awaited agents,
 * background commands, pull-request watches, a turn about to start, or an active heartbeat.
 * Older daemons omit these facts; nothing is awaited then.
 */
export function awaitsWork(agent:AgentSnapshotPayload){
 return getAgentWaitingOn(agent)>0||(agent.backgroundWork?.heartbeatCount??0)>0||agent.nextTurnPending===true||agent.pendingPermissions.length>0;
}

/** The same unread finish, with no turn after it. */
export function isUnreadFinish(agent:AgentSnapshotPayload,attentionAt:number){
 return !agent.archivedAt&&!agent.activeTurn&&['idle','closed'].includes(agent.status)
  &&agent.requiresAttention===true&&agent.attentionReason==='finished'&&clock(agent.attentionTimestamp)===attentionAt;
}

type Entry={turnId?:string;item:unknown};

/**
 * Whether the owner spoke in a turn, from its timeline; without an explicit turn, the newest
 * entry's. Undefined when the turn is untagged, missing, or possibly cut by the page.
 */
export function ownerSpokeIn(entries:readonly Entry[],window:{turnId?:string;wholeTurn:boolean;hasOlder:boolean}):boolean|undefined{
 const turnId=window.turnId??(entries.at(-1)?.turnId?.trim()||undefined);
 const turn=turnId?entries.filter(entry=>entry.turnId?.trim()===turnId):[];
 if(turn.some(entry=>(entry.item as {type?:unknown})?.type==='user_message'))return true;
 return !turn.length||turn[0]===entries[0]&&window.hasOlder&&!window.wholeTurn?undefined:false;
}
