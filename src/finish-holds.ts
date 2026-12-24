import type {AgentSnapshotPayload} from '@getpaseo/protocol/messages';
import {awaitsWork,isUnreadFinish,type FinishedTurn} from './finish-policy.js';

interface Hold{finish:FinishedTurn;timer?:NodeJS.Timeout}

/**
 * Silent finishes of self-started turns (decision 0006). One is released when nothing is awaited
 * any more, for example after a heartbeat's last run, and retired when it is read or a new turn starts.
 * Memory only: after a restart the directory snapshot decides an unread finish again.
 */
export class FinishHolds{
 private holds=new Map<string,Hold>();
 constructor(private settleMs:number,private read:(agentId:string)=>Promise<AgentSnapshotPayload|null>,
  private release:(agent:AgentSnapshotPayload,finish:FinishedTurn)=>void){}
 /** Whether this finish is held; any finish of the conversation when none is named. */
 has(agentId:string,finish?:FinishedTurn){
  const held=this.holds.get(agentId)?.finish;
  return !!held&&(!finish||(finish.turnId&&held.turnId?finish.turnId===held.turnId:finish.attentionAt===held.attentionAt));
 }
 hold(agent:AgentSnapshotPayload,finish:FinishedTurn){
  this.drop(agent.id);
  this.holds.set(agent.id,{finish});
  this.observe(agent);
 }
 drop(agentId:string){clearTimeout(this.holds.get(agentId)?.timer);this.holds.delete(agentId)}
 clear(){for(const id of [...this.holds.keys()])this.drop(id)}
 /** Every accepted observation of the conversation passes through here. */
 observe(agent:AgentSnapshotPayload){
  const hold=this.holds.get(agent.id);
  if(!hold)return;
  if(!isUnreadFinish(agent,hold.finish.attentionAt)){this.drop(agent.id);return}
  if(awaitsWork(agent)){clearTimeout(hold.timer);hold.timer=undefined;return}
  // A finished background command leaves the roster just before it starts the next turn.
  hold.timer??=setTimeout(()=>{void this.settle(agent.id,hold)},this.settleMs).unref();
 }
 private async settle(agentId:string,hold:Hold){
  const agent=await this.read(agentId).catch(()=>undefined);
  if(this.holds.get(agentId)!==hold)return;
  hold.timer=undefined;
  // A failed read decides nothing; the next directory snapshot tries again.
  if(agent===undefined)return;
  if(!agent||!isUnreadFinish(agent,hold.finish.attentionAt)){this.drop(agentId);return}
  if(awaitsWork(agent))return;
  this.drop(agentId);
  this.release(agent,{...hold.finish,timestamp:Date.now(),settled:true});
 }
}
