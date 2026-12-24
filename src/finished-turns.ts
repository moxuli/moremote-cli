import type {AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {followsFinishPolicy} from './attention-quieting.js';
import {awaitsWork,clock,isCompleted,isUnreadFinish,newestTurn,ownerRead,rowsOf,voiceOf,type Finish,type TurnEntry} from './finish-policy.js';
import {LIMITS} from './limits.js';

/** One finished turn, from the first sight of it until it alerts, stays silent for good, or is retired. */
interface Turn extends Finish{
 agent:AgentSnapshotPayload;
 entries:TurnEntry[];
 /** Seen without its turn, so it can be one that was decided before. */
 unknown?:true;
 /** Self-started, and not yet known to be the last one. */
 held?:true;
 /** Another turn began. This one counts again only if nobody speaks in that one. */
 parked?:true;
 /** Somebody spoke in a later turn, so a self-started one is not the last. */
 passed?:true;
 timer?:NodeJS.Timeout;
}
type Page<Entry extends TurnEntry>={agent:AgentSnapshotPayload|null;entries:Entry[];wholeTurn:boolean;hasOlder:boolean};
export interface FinishedTurnsPort<Entry extends TurnEntry>{
 /** The newest timeline entries; at least `turns` whole turns when given. Null when unusable. */
 read(agentId:string,turns?:number):Promise<Page<Entry>|null>;
 /** The conversation as the live directory holds it now. */
 live(agentId:string):AgentSnapshotPayload|undefined;
 fetch(agentId:string):Promise<AgentSnapshotPayload|null>;
 /** The rules for delegated and managed conversations (decisions 0004 and 0005). */
 allowed(agent:AgentSnapshotPayload,finish:Finish):Promise<boolean>;
 alert(agent:AgentSnapshotPayload,finish:Finish,entries:Entry[]):void;
 /** `state` of a conversation can have changed. */
 changed?():void;
 /** Survives reconnects and restarts. */
 journal?:{
  holdFinish(agentId:string,attentionAt:number,turnId:string,now:number):void;
  heldTurn(agentId:string,attentionAt:number):string|undefined;
  releaseFinish(agentId:string):void;
  alertedAfter(agentId:string,timestamp:number):boolean;
 };
}

const sameTurn=(a:Finish,b:Finish)=>a.turnId&&b.turnId?a.turnId===b.turnId:a.attentionAt===b.attentionAt;
const expired=(at:number)=>at+LIMITS.snapshotMs<=Date.now();

/**
 * The one place that decides about a finished turn (decision 0006). The live directory, the
 * daemon's event and the poll only report what they saw; the turn's identity makes them one finish.
 */
export class FinishedTurns<Entry extends TurnEntry>{
 private open=new Map<string,Set<Turn>>();
 /**
  * Per conversation: the newest finish, the version it was seen in, the last turn that alerted or
  * was read, and the turn that directly followed a finish with the time of its first message.
  */
 private seen=new Map<string,{finish?:Finish;version?:string;settled?:string;next?:{turnId:string;messageAt?:number}}>();
 constructor(private port:FinishedTurnsPort<Entry>,private settleMs:number){}

 /** The end of a known turn. */
 ended(agent:AgentSnapshotPayload,finish:Finish){
  if(!followsFinishPolicy(agent)){
   if(finish.followed)return;
   // Decision 0004: a Bot's wake keeps the unread clock as its identity.
   if(!finish.byOwner)finish={attentionAt:finish.attentionAt,finishedAt:finish.attentionAt};
  }
  const last=this.seen.get(agent.id)?.finish;
  if(last&&sameTurn(last,finish))return;
  this.remember(agent,{finish,...(finish.followed&&agent.activeTurn?{next:{turnId:agent.activeTurn.turnId}}:{})});
  this.start(agent,finish);
 }
 /** A conversation with an unread finish, without knowing which turn it was. */
 unread(agent:AgentSnapshotPayload){
  const attentionAt=clock(agent.attentionTimestamp);
  if(attentionAt===null||!isUnreadFinish(agent))return;
  const last=this.seen.get(agent.id);
  if(last?.version===agent.updatedAt&&last.finish?.attentionAt===attentionAt)return;
  if(this.isStale(agent,clock(agent.updatedAt)??0,attentionAt))return;
  if(!followsFinishPolicy(agent)&&last?.finish?.attentionAt===attentionAt)return;
  if(this.turns(agent.id).some(turn=>turn.unknown&&!turn.held&&turn.attentionAt===attentionAt))return;
  this.start(agent,{attentionAt,finishedAt:attentionAt},true);
 }
 /** Every accepted view of a conversation, oldest first. */
 observe(agent:AgentSnapshotPayload,previous?:AgentSnapshotPayload){
  const read=!!agent.archivedAt||ownerRead(agent,previous),spokeAt=clock(agent.lastUserMessageAt);
  const answered=spokeAt!==null&&!this.isQueuedMessage(agent);
  for(const turn of this.turns(agent.id)){
   if(read||answered&&spokeAt>turn.finishedAt)this.settled(turn);
   else if(!isUnreadFinish(agent,turn.attentionAt))this.park(turn);
   else if(!turn.parked){turn.agent=agent;if(turn.held)this.settle(turn)}
  }
 }
 /**
  * Whether the owner's newest message was already queued when the turn before it finished. Paseo
  * records it only as its own turn starts, and it says nothing about that finish.
  */
 isQueuedMessage(agent:AgentSnapshotPayload){
  const next=this.seen.get(agent.id)?.next,at=clock(agent.lastUserMessageAt);
  if(!next||at===null)return false;
  if(next.messageAt===undefined&&agent.activeTurn?.turnId===next.turnId&&at>=(clock(agent.activeTurn.startedAt)??Infinity))next.messageAt=at;
  return next.messageAt===at;
 }
 /**
  * What the newest finish shows before it alerts: nothing yet while it is being decided or could be
  * the last one, a finish without an alert while work is awaited.
  */
 state(agentId:string):'settling'|'quiet'|undefined{
  const turns=this.turns(agentId),held=turns.findLast(turn=>turn.held&&!turn.parked),turn=turns.at(-1);
  // A finish that is only looked at again changes nothing yet.
  if(held&&(turn===held||turn?.unknown))return held.timer?'settling':'quiet';
  if(!turn||turn.parked||turn.byOwner||!followsFinishPolicy(turn.agent))return;
  if(turn.unknown&&this.port.journal?.heldTurn(agentId,turn.attentionAt))return 'quiet';
  return turn.unknown&&this.port.journal?.alertedAfter(agentId,turn.attentionAt-1)?undefined:'settling';
 }
 /** Archived or removed. */
 forget(agentId:string){for(const turn of this.turns(agentId))this.close(turn);this.seen.delete(agentId);this.port.journal?.releaseFinish(agentId)}
 /** Ends this connection; a held finish is decided again by the next one. */
 stop(){for(const turns of this.open.values())for(const turn of turns)clearTimeout(turn.timer);this.open.clear();this.seen.clear()}

 private turns(agentId:string){return [...this.open.get(agentId)??[]]}
 private remember(agent:AgentSnapshotPayload,news:{finish?:Finish;settled?:string;next?:{turnId:string}}){
  if(this.seen.size>=LIMITS.attention&&!this.seen.has(agent.id))this.seen.delete(this.seen.keys().next().value!);
  this.seen.set(agent.id,{...this.seen.get(agent.id),version:agent.updatedAt,...news});
 }
 private isStale(agent:AgentSnapshotPayload,at:number,attentionAt:number){
  return expired(at)&&!awaitsWork(agent)&&!this.port.journal?.heldTurn(agent.id,attentionAt);
 }
 private start(agent:AgentSnapshotPayload,finish:Finish,unknown=false){
  const turn:Turn={...finish,agent,entries:[],...(unknown?{unknown}:{})},turns=this.open.get(agent.id)??new Set();
  this.open.set(agent.id,turns.add(turn));
  void this.decide(turn);
 }
 private isOpen(turn:Turn){return !!this.open.get(turn.agent.id)?.has(turn)}
 private close(turn:Turn){
  clearTimeout(turn.timer);turn.timer=undefined;
  const id=turn.agent.id,turns=this.open.get(id);
  if(!turns?.delete(turn))return;
  if(!turns.size)this.open.delete(id);
  if(turn.held)this.port.journal?.releaseFinish(id);
  this.port.changed?.();
 }
 /** Alerted or read: this turn never needs an alert again. */
 private settled(turn:Turn){if(turn.turnId)this.remember(turn.agent,{settled:turn.turnId});this.close(turn)}
 private park(turn:Turn){clearTimeout(turn.timer);turn.timer=undefined;turn.parked=true}

 private async decide(turn:Turn){
  const id=turn.agent.id,policy=followsFinishPolicy(turn.agent),blank={agent:null,entries:[],wholeTurn:false,hasOlder:true};
  let page:Page<TurnEntry>=await this.port.read(id).catch(()=>null)??blank;
  if(!this.isOpen(turn))return;
  const more=async()=>{
   const next=page.hasOlder?await this.port.read(id,3).catch(()=>null):null;
   if(next)page=next;
   return this.isOpen(turn);
  };
  // The page is read after the finish, and a finish can reach the directory without its title.
  if(page.agent?.title)turn.agent={...turn.agent,title:page.agent.title};
  let known=false;
  if(turn.unknown){
   // The page must still show the finish it is asked about.
   if(page.agent&&!isUnreadFinish(page.agent,turn.attentionAt)){this.close(turn);return}
   if(policy){
    let newest=newestTurn(page.entries,turn.attentionAt);
    if(!newest.turnId&&page.entries.some(entry=>entry.turnId)){if(!await more())return;newest=newestTurn(page.entries,turn.attentionAt)}
    // The journal knows a silent finish even when its timeline cannot be read.
    const held=newest.turnId?undefined:this.port.journal?.heldTurn(id,turn.attentionAt);
    known=!!held;
    Object.assign(turn,newest,held?{turnId:held}:{});
   }
   const last=this.seen.get(id),again=this.turns(id).find(other=>other!==turn&&sameTurn(other,turn));
   if(again){this.remember(turn.agent,{finish:again});this.resume(again,turn);return}
   const repeated=last?.finish&&sameTurn(last.finish,turn)||!!turn.turnId&&last?.settled===turn.turnId;
   this.remember(turn.agent,{finish:repeated?{...last!.finish??turn,attentionAt:turn.attentionAt}:turn});
   if(repeated||(clock(turn.agent.lastUserMessageAt)??0)>turn.finishedAt){this.settled(turn);return}
  }
  const allowed=await this.port.allowed(turn.agent,turn);
  if(!this.isOpen(turn))return;
  if(!allowed){this.close(turn);return}
  if(policy&&turn.turnId){
   const {turnId}=turn,voice=()=>known?'assistant':voiceOf(page.entries,{turnId,...page});
   let rows=rowsOf(page.entries,turnId),speaker=voice();
   // A turn or two can already follow the finished one.
   if(turn.followed?!isCompleted(rows):speaker===undefined&&!turn.byOwner){
    if(!await more())return;
    rows=rowsOf(page.entries,turnId);speaker=voice();
   }
   if(rows.length)turn.entries=rows;
   if(turn.followed&&!isCompleted(rows)){this.close(turn);return}
   // Only evidence keeps an alert back; anything unknown alerts.
   if(!turn.byOwner&&speaker==='nobody'){
    const before=this.turns(id).filter(other=>other!==turn&&!other.followed);
    const older=before.at(-1);
    if(older)this.resume(older,turn);else this.close(turn);
    return;
   }
   this.pass(turn);
   if(!turn.byOwner&&speaker==='assistant'){
    if(turn.passed||this.isStale(turn.agent,turn.finishedAt,turn.attentionAt)){this.close(turn);return}
    turn.held=true;this.hold(turn);return;
   }
  }
  if(!turn.entries.length)turn.entries=page.entries;
  this.alert(turn);
 }
 /** Somebody spoke in this turn, so no self-started turn before it is the last one. */
 private pass(turn:Turn){
  for(const older of this.turns(turn.agent.id)){
   if(older===turn)return;
   if(older.held)this.close(older);else older.passed=true;
  }
 }
 /** The finish seen now is, or adds nothing to, an earlier one: that one takes its place. */
 private resume(older:Turn,by:Turn){
  older.agent=by.agent;older.attentionAt=by.attentionAt;older.parked=undefined;
  if(by.parked)this.park(older);
  this.close(by);
  if(older.held)this.hold(older);
 }
 private hold(turn:Turn){
  this.port.journal?.holdFinish(turn.agent.id,turn.attentionAt,turn.turnId!,Date.now());
  if(!turn.parked)this.settle(turn);
  this.port.changed?.();
 }
 /** Restarts the wait whenever something is awaited again, so an earlier release cannot go out. */
 private settle(turn:Turn){
  const waited=!turn.timer;
  if(awaitsWork(turn.agent)){clearTimeout(turn.timer);turn.timer=undefined}
  // A finished background command leaves the roster just before it starts the next turn.
  else turn.timer??=setTimeout(()=>{void this.release(turn)},this.settleMs).unref();
  if(waited!==!turn.timer)this.port.changed?.();
 }
 private async release(turn:Turn){
  const {timer}=turn,id=turn.agent.id;
  // The live directory already cancelled this timer if anything changed. Without it, look again.
  if(!this.port.live(id)){
   const agent=await this.port.fetch(id).catch(()=>undefined);
   if(!this.isOpen(turn)||turn.timer!==timer)return;
   turn.timer=undefined;
   // A failed read decides nothing; the next poll tries again.
   if(agent===undefined)return;
   if(!agent){this.close(turn);return}
   if(!isUnreadFinish(agent,turn.attentionAt)){if(ownerRead(agent))this.settled(turn);else this.park(turn);return}
   turn.agent=agent;
   if(awaitsWork(agent))return;
  }
  // Its text is still missing when the journal alone knew it.
  if(!turn.entries.length){
   const page=await this.port.read(id,3).catch(()=>null);
   if(!this.isOpen(turn)||turn.timer!==timer&&turn.timer||turn.parked||awaitsWork(turn.agent))return;
   turn.entries=rowsOf(page?.entries??[],turn.turnId);
  }
  turn.finishedAt=Date.now();
  this.alert(turn);
 }
 private alert(turn:Turn){
  this.settled(turn);
  if(!expired(turn.finishedAt))this.port.alert(turn.agent,turn,turn.entries as Entry[]);
 }
}
