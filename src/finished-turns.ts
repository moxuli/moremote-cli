import type {AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {followsFinishPolicy} from './attention-quieting.js';
import {awaitsWork,clock,isUnreadFinish,newestTurn,ownerRead,ownerSpokeIn,type Finish,type TurnEntry} from './finish-policy.js';
import {LIMITS} from './limits.js';

/** One finished turn, from the first sight of it until it alerts, stays silent for good, or is retired. */
interface Turn extends Finish{
 agent:AgentSnapshotPayload;
 entries:TurnEntry[];
 /** Self-started, and not yet known to be the last one. */
 held?:true;
 /** Another turn began while this one was being read. */
 superseded?:true;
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
 /** Conversations with a held finish; it survives reconnects and restarts. */
 holds?:{holdFinish(agentId:string,attentionAt:number,now:number):void;holdsFinish(agentId:string,attentionAt:number):boolean;releaseFinish(agentId:string):void};
}

const sameTurn=(a:Finish,b:Finish)=>a.turnId&&b.turnId?a.turnId===b.turnId:a.attentionAt===b.attentionAt;
const expired=(at:number)=>at+LIMITS.snapshotMs<=Date.now();

/**
 * The one place that decides about a finished turn (decision 0006). The live directory, the
 * daemon's event and the poll only report what they saw; the turn's identity makes them one finish.
 */
export class FinishedTurns<Entry extends TurnEntry>{
 private open=new Map<string,Set<Turn>>();
 /** The newest finish handled per conversation, and the version of the conversation it was seen in. */
 private seen=new Map<string,{finish?:Finish;version?:string}>();
 constructor(private port:FinishedTurnsPort<Entry>,private settleMs:number){}

 /** The end of a known turn. */
 ended(agent:AgentSnapshotPayload,finish:Finish){
  // Decision 0004: a Bot's wake keeps the unread clock as its identity.
  if(!followsFinishPolicy(agent)&&!finish.byOwner)finish={attentionAt:finish.attentionAt,finishedAt:finish.attentionAt};
  const last=this.seen.get(agent.id)?.finish;
  if(last&&sameTurn(last,finish))return;
  this.remember(agent,finish);
  this.start(agent,finish);
 }
 /** A conversation with an unread finish, without knowing which turn it was. */
 unread(agent:AgentSnapshotPayload){
  const attentionAt=clock(agent.attentionTimestamp);
  if(attentionAt===null||!isUnreadFinish(agent))return;
  const last=this.seen.get(agent.id);
  if(last?.version===agent.updatedAt&&last.finish?.attentionAt===attentionAt)return;
  if(expired(clock(agent.updatedAt)??0)&&!awaitsWork(agent)&&!this.port.holds?.holdsFinish(agent.id,attentionAt))return;
  if(!followsFinishPolicy(agent)&&last?.finish?.attentionAt===attentionAt)return;
  if([...this.open.get(agent.id)??[]].some(turn=>!turn.turnId&&turn.attentionAt===attentionAt&&!turn.held))return;
  this.start(agent,{attentionAt,finishedAt:attentionAt},true);
 }
 /** Every accepted view of a conversation, oldest first. */
 observe(agent:AgentSnapshotPayload,previous?:AgentSnapshotPayload){
  const read=!!agent.archivedAt||ownerRead(agent,previous),spokeAt=clock(agent.lastUserMessageAt);
  for(const turn of [...this.open.get(agent.id)??[]]){
   if(read||spokeAt!==null&&spokeAt>turn.finishedAt)this.close(turn);
   else if(isUnreadFinish(agent,turn.attentionAt)){turn.agent=agent;if(turn.held)this.settle(turn)}
   else if(turn.held)this.close(turn);
   else turn.superseded=true;
  }
 }
 /** Whether the newest finish raises no alert, or none yet. */
 isQuiet(agentId:string){const turn=[...this.open.get(agentId)??[]].at(-1);return !!turn&&!turn.byOwner&&followsFinishPolicy(turn.agent)}
 /** Archived or removed. */
 forget(agentId:string){for(const turn of [...this.open.get(agentId)??[]])this.close(turn);this.seen.delete(agentId);this.port.holds?.releaseFinish(agentId)}
 /** Ends this connection; a held finish is decided again by the next one. */
 stop(){for(const turns of this.open.values())for(const turn of turns)clearTimeout(turn.timer);this.open.clear();this.seen.clear()}

 private remember(agent:AgentSnapshotPayload,finish:Finish){
  if(this.seen.size>=LIMITS.attention&&!this.seen.has(agent.id))this.seen.delete(this.seen.keys().next().value!);
  this.seen.set(agent.id,{finish,version:agent.updatedAt});
 }
 private start(agent:AgentSnapshotPayload,finish:Finish,unknown=false){
  const turn:Turn={...finish,agent,entries:[]},turns=this.open.get(agent.id)??new Set();
  this.open.set(agent.id,turns.add(turn));
  void this.decide(turn,unknown);
 }
 private isOpen(turn:Turn){return !!this.open.get(turn.agent.id)?.has(turn)}
 private close(turn:Turn){
  clearTimeout(turn.timer);
  const id=turn.agent.id,turns=this.open.get(id);
  if(!turns?.delete(turn))return;
  if(!turns.size)this.open.delete(id);
  if(turn.held)this.port.holds?.releaseFinish(id);
 }
 private async decide(turn:Turn,unknown:boolean){
  const id=turn.agent.id,tail=await this.port.read(id).catch(()=>null);
  if(!this.isOpen(turn))return;
  if(unknown){
   // The page must still show the finish it is asked about.
   if(tail&&!(tail.agent&&isUnreadFinish(tail.agent,turn.attentionAt))){this.close(turn);return}
   if(followsFinishPolicy(turn.agent))Object.assign(turn,newestTurn(tail?.entries??[],turn.attentionAt));
   const last=this.seen.get(id)?.finish;
   this.remember(turn.agent,last&&sameTurn(last,turn)?last:turn);
   if(last&&sameTurn(last,turn)||(clock(turn.agent.lastUserMessageAt)??0)>turn.finishedAt){this.close(turn);return}
  }
  // The page is read after the finish, and a finish can reach the directory without its title.
  if(tail?.agent?.title)turn.agent={...turn.agent,title:tail.agent.title};
  const {turnId}=turn,own=tail?.entries.filter(entry=>turnId&&entry.turnId?.trim()===turnId)??[];
  turn.entries=own.length?own:tail?.entries??[];
  const allowed=await this.port.allowed(turn.agent,turn);
  if(!this.isOpen(turn))return;
  if(!allowed){this.close(turn);return}
  if(followsFinishPolicy(turn.agent)&&!turn.byOwner&&turnId){
   let spoke=tail?ownerSpokeIn(tail.entries,{turnId,wholeTurn:false,hasOlder:tail.hasOlder}):undefined;
   if(spoke===undefined){
    // A turn or two can already follow the finished one.
    const page=await this.port.read(id,3).catch(()=>null);
    if(!this.isOpen(turn))return;
    if(page)spoke=ownerSpokeIn(page.entries,{turnId,...page});
   }
   // Only evidence keeps an alert back; anything unknown alerts.
   if(spoke===false){
    if(turn.superseded||expired(turn.finishedAt)&&!awaitsWork(turn.agent)&&!this.port.holds?.holdsFinish(id,turn.attentionAt)){this.close(turn);return}
    for(const older of [...this.open.get(id)??[]])if(older.held)this.close(older);
    turn.held=true;this.port.holds?.holdFinish(id,turn.attentionAt,Date.now());
    this.settle(turn);return;
   }
  }
  this.alert(turn);
 }
 /** Restarts the wait whenever something is awaited again, so an earlier release cannot go out. */
 private settle(turn:Turn){
  if(awaitsWork(turn.agent)){clearTimeout(turn.timer);turn.timer=undefined;return}
  // A finished background command leaves the roster just before it starts the next turn.
  turn.timer??=setTimeout(()=>{void this.release(turn)},this.settleMs).unref();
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
   if(!agent||!isUnreadFinish(agent,turn.attentionAt)){this.close(turn);return}
   turn.agent=agent;
   if(awaitsWork(agent))return;
  }
  turn.finishedAt=Date.now();
  this.alert(turn);
 }
 private alert(turn:Turn){
  this.close(turn);
  if(!expired(turn.finishedAt))this.port.alert(turn.agent,turn,turn.entries as Entry[]);
 }
}
