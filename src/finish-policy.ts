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
 /** The next turn followed at once, so Paseo marked no finish; the timeline must show that it completed. */
 followed?:true;
}

export const clock=(value:string|null|undefined)=>{const parsed=Date.parse(value??'');return Number.isSafeInteger(parsed)&&parsed>=0?parsed:null};

/** The turn that ended between two observations of one conversation. */
export function finishedTurn(previous:AgentSnapshotPayload|undefined,agent:AgentSnapshotPayload):(Finish&{turnId:string})|null{
 const turn=previous?.activeTurn;
 if(!turn||agent.activeTurn?.turnId===turn.turnId)return null;
 const startedAt=clock(turn.startedAt),marked=agent.requiresAttention&&agent.attentionReason==='finished'?clock(agent.attentionTimestamp):null;
 const fresh=marked!==null&&(startedAt===null||marked>=startedAt);
 // Paseo moves this clock only for a person's message, whether it starts or steers a turn.
 const spokeAt=clock((agent.activeTurn?previous:agent).lastUserMessageAt);
 const byOwner=startedAt!==null&&spokeAt!==null&&spokeAt>=startedAt?{byOwner:true as const}:{};
 if(agent.activeTurn&&!fresh){
  // With a message queued, Paseo starts its turn without marking the finish before it.
  const at=clock(agent.activeTurn.startedAt)??clock(agent.updatedAt)??Date.now();
  return byOwner.byOwner&&agent.attentionReason!=='error'?{turnId:turn.turnId,attentionAt:at,finishedAt:at,...byOwner,followed:true}:null;
 }
 if(marked===null||!agent.activeTurn&&!['idle','closed'].includes(agent.status))return null;
 return {turnId:turn.turnId,attentionAt:marked,finishedAt:fresh?marked:clock(agent.updatedAt)??Date.now(),...byOwner};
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

export interface TurnEntry{turnId?:string;timestamp:string;item:unknown;turnMetrics?:readonly unknown[]}
type Item={type?:unknown;text?:unknown};
const item=(entry:TurnEntry)=>entry.item as Item;
const said=(entry:TurnEntry)=>item(entry)?.type==='assistant_message'&&typeof item(entry).text==='string'&&(item(entry).text as string).trim()!=='';
const byOwner=(entry:TurnEntry)=>item(entry)?.type==='user_message';
const tagOf=(entry:TurnEntry|undefined)=>entry?.turnId?.trim()||undefined;
export const rowsOf=<Entry extends TurnEntry>(entries:readonly Entry[],turnId:string|undefined)=>turnId?entries.filter(entry=>tagOf(entry)===turnId):[];

/**
 * Who spoke in a turn, from its timeline: the owner, only the assistant, or nobody. Undefined when
 * the turn is untagged, missing, or possibly cut by the page.
 */
export function voiceOf(entries:readonly TurnEntry[],window:{turnId?:string;wholeTurn:boolean;hasOlder:boolean}):'owner'|'assistant'|'nobody'|undefined{
 const turn=rowsOf(entries,window.turnId);
 if(turn.some(byOwner))return 'owner';
 const whole=window.wholeTurn||!window.hasOlder;
 if(!window.turnId||!entries.some(tagOf)||!whole&&(!turn.length||turn[0]===entries[0]))return undefined;
 return turn.some(said)?'assistant':'nobody';
}

/** Paseo stamps the last reply of a completed turn; a stopped or failed turn has no such stamp. */
export const isCompleted=(turn:readonly TurnEntry[])=>!!turn.findLast(said)?.turnMetrics?.length;

/**
 * The newest turn somebody spoke in, for a finish seen without its turn. Paseo gives a notice or a
 * task report written between turns a turn id of its own, so the newest id can be no turn at all.
 */
export function newestTurn(entries:readonly TurnEntry[],attentionAt:number):{turnId?:string;finishedAt:number}{
 const turnId=tagOf(entries.findLast(entry=>tagOf(entry)&&(said(entry)||byOwner(entry))));
 if(!turnId)return {finishedAt:attentionAt};
 const last=entries.findLastIndex(entry=>tagOf(entry)===turnId),startedAt=clock(rowsOf(entries,turnId)[0].timestamp);
 // The unread clock belongs to another finish when the turn began after it, or a wordless turn came between.
 const other=startedAt!==null&&startedAt>attentionAt||entries.slice(last+1).some(entry=>(clock(entry.timestamp)??Infinity)<=attentionAt);
 return {turnId,finishedAt:other?clock(entries[last].timestamp)??attentionAt:attentionAt};
}
