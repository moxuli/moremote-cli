import type {AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {canonical,digest} from './journal.js';
import type {AgentReads,ManagingBot} from './attention-quieting.js';

// Decision 0004: a deferred alert is published only if, when its grace period ends, the
// blocker is still there and its Bot has not taken it to the owner itself.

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

/** Never throws: without evidence the alert is owed, as it was before the grace period. */
export async function stillOwed(deferral:Pick<Deferral,'subject'|'bot'>,reads:AgentReads):Promise<boolean>{
 const {subject,bot}=deferral;
 try{
  const agent=await reads.agent(subject.agentId);
  if(!agent)return false;
  if('requestId' in subject){
   const request=agent.pendingPermissions.find(candidate=>candidate.id===subject.requestId);
   if(!request||requestFingerprint(request)!==subject.fingerprint)return false;
  }else if(!agent.requiresAttention||agent.attentionReason!=='error'||agent.activeTurn||Date.parse(agent.attentionTimestamp??'')!==subject.errorAt)return false;
  // A Bot waiting on its owner has escalated; its own question already alerted.
  const managing=bot.serverId?await reads.linkedAgent?.(bot.serverId,bot.id):await reads.agent(bot.id);
  return !managing?.pendingPermissions.length;
 }catch{return true}
}

export interface DeferralStore{
 dueDeferrals(now:number):Deferral[];
 settleDeferral(key:string,owed:boolean,now:number):void;
}
/** Each due deferral is checked once, then released to every phone or retired for all of them. */
export async function settleDeferrals(journal:DeferralStore,reads:AgentReads,now:number){
 for(const deferral of journal.dueDeferrals(now))journal.settleDeferral(deferral.key,await stillOwed(deferral,reads),Date.now());
}
