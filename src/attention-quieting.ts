import type {AgentSnapshotPayload} from '@getpaseo/protocol/messages';

// Decision 0003: the phone is not alerted about work it does not list or work a
// MoRemote Bot handles. Only positive evidence quiets an alert; every failure alerts.

export type AttentionKind='finished'|'question'|'permission'|'error';
export type TurnStarter={turnId:string;by:'user'}|{turnId:string;by:'agent';senderId:string;senderServerId?:string};
export interface QuietReads{
 /** null when the agent is not on this host; throws when the read fails. */
 agent(agentId:string):Promise<AgentSnapshotPayload|null>;
 /** null when the turn's first entry is not in evidence. */
 turnStarter(agent:AgentSnapshotPayload):Promise<TurnStarter|null>;
 /**
  * An agent on a host this one links to, read through the link; null when it is not there.
  * Throws when the host cannot be reached. Absent when this host cannot route.
  */
 linkedAgent?(serverId:string,agentId:string):Promise<AgentSnapshotPayload|null>;
}

const PARENT='paseo.parent-agent-id', BOT='moremote.bot', SUPERVISOR='moremote.supervisor', SUPERVISOR_SERVER='moremote.supervisor-server', DORMANCY='moremote.bot-dormancy-hours';
const DEFAULT_DORMANCY_HOURS=24;

/** An empty label reads as absent, as in the app. */
function label(agent:AgentSnapshotPayload,key:string):string|null{
 const value=agent.labels?.[key];
 return typeof value==='string'&&value.trim()?value.trim():null;
}
function nonempty(value:string|null|undefined){return value?.trim()||null}

/** Only these agents can be quieted, so ordinary conversations never pay for a read. */
export function quietCandidate(agent:AgentSnapshotPayload){
 return label(agent,PARENT)!==null||label(agent,SUPERVISOR)!==null||label(agent,BOT)!==null;
}

/** A Bot whose watcher still runs: labelled, not archived, its user spoke within its dormancy window. */
export function isLiveBot(agent:AgentSnapshotPayload,now:number){
 if(!label(agent,BOT)||agent.archivedAt)return false;
 const hours=Number(label(agent,DORMANCY));
 const window=(Number.isFinite(hours)&&hours>0?hours:DEFAULT_DORMANCY_HOURS)*3600_000;
 const since=Date.parse(agent.lastUserMessageAt??agent.createdAt);
 return Number.isFinite(since)&&now<=since+window;
}

/**
 * The first entry of a turn: a user message, or an agent message naming its sender.
 * Without an explicit turn, the turn is the newest entry's; an untagged newest entry
 * is unknown ownership. An item page whose first entry belongs to the turn may have
 * cut it, unless the page holds whole turns or has nothing older.
 */
export function turnStarterFrom(entries:readonly {turnId?:string;item:unknown}[],
 window:{turnId?:string;wholeTurn:boolean;hasOlder:boolean}):TurnStarter|null{
 const turnId=nonempty(window.turnId)??nonempty(entries.at(-1)?.turnId);
 if(!turnId)return null;
 const index=entries.findIndex(entry=>entry.turnId?.trim()===turnId);
 if(index<0||(index===0&&window.hasOlder&&!window.wholeTurn))return null;
 const item=entries[index].item as {type?:unknown;agentMessage?:{sender?:{id?:unknown;serverId?:unknown}}};
 if(item?.type==='user_message')return {turnId,by:'user'};
 const from=item?.type==='tool_call'?item.agentMessage?.sender:undefined;
 if(typeof from?.id!=='string'||!from.id.trim())return null;
 const server=typeof from.serverId==='string'&&from.serverId.trim()?from.serverId.trim():undefined;
 return {turnId,by:'agent',senderId:from.id.trim(),...(server?{senderServerId:server}:{})};
}

/** Never throws: a failed read delivers the alert as before. Liveness uses the clock after each read. */
export async function shouldQuiet(agent:AgentSnapshotPayload,kind:AttentionKind,reads:QuietReads,now:number|(()=>number)=Date.now):Promise<boolean>{
 const clock=typeof now==='function'?now:()=>now;
 if(!quietCandidate(agent))return false;
 try{
  const parentId=label(agent,PARENT);
  if(parentId){
   // The sidebar lists a delegated child only when both workspaces are known and differ.
   const parent=await reads.agent(parentId);
   const own=nonempty(agent.workspaceId), theirs=nonempty(parent?.workspaceId);
   if(!own||!theirs||own===theirs)return true;
  }
  const supervisor=label(agent,SUPERVISOR);
  if(!label(agent,BOT)&&(!supervisor||supervisor===agent.id))return false;
  const starter=await reads.turnStarter(agent);
  const selfBot=isLiveBot(agent,clock());
  if(starter?.by!=='agent')return false;
  // A wake: the Bot's own message. Its questions are how it reaches its user.
  if(selfBot&&starter.senderId===agent.id)return kind==='finished'||kind==='error';
  if(!supervisor||supervisor===agent.id||starter.senderId!==supervisor)return false;
  // A Bot on another host (spec 20, Across hosts): the turn must come from that host, and the
  // Bot must be read live through this host's link to it. No link, no read: the alert stays.
  const server=label(agent,SUPERVISOR_SERVER);
  if(server){
   if(starter.senderServerId!==server||!reads.linkedAgent)return false;
   const remote=await reads.linkedAgent(server,supervisor);
   return remote!==null&&isLiveBot(remote,clock());
  }
  const managing=await reads.agent(supervisor);
  return managing!==null&&isLiveBot(managing,clock());
 }catch{return false}
}
