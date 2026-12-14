import type {AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {canonical,digest} from './journal.js';
import {DEFER_EXPIRY_MARGIN_MS,ESCALATED_RECHECK_MS,type AgentReads,type ManagingBot} from './attention-quieting.js';

// Decision 0004: a deferred alert is published only if, when its grace period ends, the
// blocker is still there. While its Bot waits on the owner, it is checked again later.

/** What a deferred alert waits on. Its identity survives reconnects and restarts. */
export type DeferredSubject={agentId:string;requestId:string;fingerprint:string}|{agentId:string;errorAt:number};
export type Deferral={key:string;firstSeen:number;subject:DeferredSubject;bot:ManagingBot};
type Request=AgentSnapshotPayload['pendingPermissions'][number];

export function requestFingerprint(request:Request){return digest(canonical(request))}
export function requestDeferral(serverId:string,agentId:string,request:Request,fingerprint=requestFingerprint(request)){
 return {key:['request',serverId,agentId,request.id,fingerprint].join('\n'),subject:{agentId,requestId:request.id,fingerprint}};
}
export function errorDeferral(serverId:string,agentId:string,errorAt:number){
 return {key:['error',serverId,agentId,errorAt].join('\n'),subject:{agentId,errorAt}};
}

export type Owed='owed'|'handled'|'escalated';
/** Never throws: without evidence the alert is owed, as it was before the grace period. */
export async function stillOwed(deferral:Pick<Deferral,'subject'|'bot'>,reads:AgentReads):Promise<Owed>{
 const {subject,bot}=deferral;
 try{
  const agent=await reads.agent(subject.agentId);
  if(!agent)return 'handled';
  if('requestId' in subject){
   const request=agent.pendingPermissions.find(candidate=>candidate.id===subject.requestId);
   if(!request||requestFingerprint(request)!==subject.fingerprint)return 'handled';
  }else if(!agent.requiresAttention||agent.attentionReason!=='error'||agent.activeTurn||Date.parse(agent.attentionTimestamp??'')!==subject.errorAt)return 'handled';
  // A Bot waiting on its owner cannot handle this yet, and its own question already alerted.
  const managing=bot.serverId?await reads.linkedAgent?.(bot.serverId,bot.id):await reads.agent(bot.id);
  return managing?.pendingPermissions.length?'escalated':'owed';
 }catch{return 'owed'}
}

export interface DeferralStore{
 dueDeferrals(now:number):(Deferral&{expiresAt:number})[];
 settleDeferral(key:string,owed:boolean|number,now:number):void;
}
/**
 * Each due deferral is checked once for every phone: released, retired, or, while its Bot
 * waits on the owner, checked again later. The last check before its envelope expires releases it.
 */
export async function settleDeferrals(journal:DeferralStore,reads:AgentReads,now:number){
 for(const deferral of journal.dueDeferrals(now)){
  const owed=await stillOwed(deferral,reads),at=Date.now(),last=deferral.expiresAt-DEFER_EXPIRY_MARGIN_MS;
  journal.settleDeferral(deferral.key,owed==='escalated'&&at<last?Math.min(at+ESCALATED_RECHECK_MS,last):owed!=='handled',at);
 }
}
