import type {AgentSnapshotPayload} from '@getpaseo/protocol/messages';

// Decision 0004 (amending 0003): the phone is not alerted about work it does not list.
// A live MoRemote Bot gets a grace period for the blockers in the turns it starts; if it
// has not handled one by then, the owner is alerted. Only positive evidence holds an alert
// back; every failure alerts.

export type AttentionKind='finished'|'question'|'permission'|'error';
export type TurnStarter={turnId:string;by:'user'}|{turnId:string;by:'agent';senderId:string;senderServerId?:string};
/** The Bot that handles a deferred alert; `serverId` when it runs on a linked host. */
export type ManagingBot={id:string;serverId?:string};
export type Verdict={action:'deliver'}|{action:'drop'}|{action:'defer';bot:ManagingBot};
export interface AgentReads{
 /** null when the agent is not on this host; throws when the read fails. */
 agent(agentId:string):Promise<AgentSnapshotPayload|null>;
 /**
  * An agent on a host this one links to, read through the link; null when it is not there.
  * Throws when the host cannot be reached. Absent when this host cannot route.
  */
 linkedAgent?(serverId:string,agentId:string):Promise<AgentSnapshotPayload|null>;
}
export interface QuietReads extends AgentReads{
 /** null when the turn's first entry is not in evidence. */
 turnStarter(agent:AgentSnapshotPayload):Promise<TurnStarter|null>;
}

/** How long a live Bot has to handle a blocker before the owner is alerted. */
export const BOT_GRACE_MS=180_000;
/** A deferred alert is released at least this long before its envelope expires, so delivery can still retry. */
export const DEFER_EXPIRY_MARGIN_MS=60_000;
/** While the managing Bot waits on its owner, a due alert is checked again this often. */
export const ESCALATED_RECHECK_MS=30_000;

const PARENT='paseo.parent-agent-id', BOT='moremote.bot', SUPERVISOR='moremote.supervisor', SUPERVISOR_SERVER='moremote.supervisor-server', DORMANCY='moremote.bot-dormancy-hours';
const DEFAULT_DORMANCY_HOURS=24;
const DELIVER:Verdict={action:'deliver'}, DROP:Verdict={action:'drop'};

/** An empty label reads as absent, as in the app. */
function label(agent:AgentSnapshotPayload,key:string):string|null{
 const value=agent.labels?.[key];
 return typeof value==='string'&&value.trim()?value.trim():null;
}
function nonempty(value:string|null|undefined){return value?.trim()||null}

/** Only these agents can be held back, so ordinary conversations and Bots never pay for a read. */
export function quietCandidate(agent:AgentSnapshotPayload){
 return label(agent,PARENT)!==null||label(agent,SUPERVISOR)!==null;
}

/**
 * Whose finishes the finish policy decides (decision 0006). A delegated conversation reports to
 * the agent that created it, and every completion of a Bot's own conversation is a summary.
 */
export function followsFinishPolicy(agent:AgentSnapshotPayload){
 return label(agent,PARENT)===null&&label(agent,BOT)===null;
}
/** A Bot follows it only for the turns its owner spoke in. */
export function finishObservedFor(agent:AgentSnapshotPayload,byOwner:boolean|undefined){
 return followsFinishPolicy(agent)||label(agent,PARENT)===null&&byOwner===true;
}

/** A Bot whose watcher still runs: labelled, not archived, not in error, its user spoke within its dormancy window. */
export function isLiveBot(agent:AgentSnapshotPayload,now:number){
 if(!label(agent,BOT)||agent.archivedAt||agent.status==='error')return false;
 const hours=Number(label(agent,DORMANCY));
 const window=(Number.isFinite(hours)&&hours>0?hours:DEFAULT_DORMANCY_HOURS)*3600_000;
 const since=Date.parse(agent.lastUserMessageAt??agent.createdAt);
 return Number.isFinite(since)&&now<=since+window;
}

type Entry={turnId?:string;item:unknown};
const isUserMessage=(entry:Entry)=>(entry.item as {type?:unknown})?.type==='user_message';

/**
 * The first entry of a turn: a user message, or an agent message naming its sender.
 * A user message anywhere in the turn makes it the user's: they steered it.
 * Without an explicit turn, the turn is the newest entry's; an untagged newest entry
 * is unknown ownership. An item page whose first entry belongs to the turn may have
 * cut it, unless the page holds whole turns or has nothing older.
 */
export function turnStarterFrom(entries:readonly Entry[],
 window:{turnId?:string;wholeTurn:boolean;hasOlder:boolean}):TurnStarter|null{
 const turnId=nonempty(window.turnId)??nonempty(entries.at(-1)?.turnId);
 if(!turnId)return null;
 const turn=entries.filter(entry=>entry.turnId?.trim()===turnId);
 if(turn.some(isUserMessage))return {turnId,by:'user'};
 if(!turn.length||(turn[0]===entries[0]&&window.hasOlder&&!window.wholeTurn))return null;
 const item=turn[0].item as {type?:unknown;agentMessage?:{sender?:{id?:unknown;serverId?:unknown}}};
 const from=item?.type==='tool_call'?item.agentMessage?.sender:undefined;
 if(typeof from?.id!=='string'||!from.id.trim())return null;
 const server=typeof from.serverId==='string'&&from.serverId.trim()?from.serverId.trim():undefined;
 return {turnId,by:'agent',senderId:from.id.trim(),...(server?{senderServerId:server}:{})};
}

/**
 * The decision table of decision 0004. Never throws: a failed read delivers the alert.
 * Liveness uses the clock after each read.
 */
export async function classify(agent:AgentSnapshotPayload,kind:AttentionKind,reads:QuietReads,now:number|(()=>number)=Date.now):Promise<Verdict>{
 const clock=typeof now==='function'?now:()=>now;
 if(!quietCandidate(agent))return DELIVER;
 try{
  const parentId=label(agent,PARENT);
  if(parentId){
   // Decision 0005: a delegated conversation reports to the agent that created it, in any
   // workspace. Only a Bot's helper can still reach the owner, through the Bot's rules.
   const parent=await reads.agent(parentId);
   return parent&&label(parent,BOT)?await helper(agent,parent,kind,reads,clock):DROP;
  }
  // A Bot's own conversation always alerts: its wake completion is the one summary.
  const supervisor=label(agent,SUPERVISOR);
  if(!supervisor||supervisor===agent.id)return DELIVER;
  const starter=await reads.turnStarter(agent);
  if(starter?.by!=='agent'||starter.senderId!==supervisor)return DELIVER;
  const bot=await liveSupervisor(agent,supervisor,starter.senderServerId,reads,clock);
  if(!bot)return DELIVER;
  return kind==='finished'?DROP:{action:'defer',bot};
 }catch{return DELIVER}
}

/** A hidden helper of a Bot: the Bot reports its completion; its blockers fall back to the owner. */
async function helper(agent:AgentSnapshotPayload,parent:AgentSnapshotPayload,kind:AttentionKind,reads:QuietReads,clock:()=>number):Promise<Verdict>{
 const starter=await reads.turnStarter(agent);
 if(starter?.by==='user')return DELIVER;
 if(kind==='finished')return DROP;
 const fromBot=starter?.by==='agent'&&starter.senderId===parent.id;
 return fromBot&&isLiveBot(parent,clock())?{action:'defer',bot:{id:parent.id}}:DELIVER;
}

/**
 * The managing Bot, when it is live. A Bot on another host (spec 20, Across hosts): the turn
 * must come from that host, and the Bot must be read live through this host's link to it.
 */
async function liveSupervisor(agent:AgentSnapshotPayload,supervisor:string,senderServerId:string|undefined,reads:QuietReads,clock:()=>number):Promise<ManagingBot|null>{
 const server=label(agent,SUPERVISOR_SERVER);
 if(server){
  if(senderServerId!==server||!reads.linkedAgent)return null;
  const remote=await reads.linkedAgent(server,supervisor);
  return remote!==null&&isLiveBot(remote,clock())?{id:supervisor,serverId:server}:null;
 }
 const managing=await reads.agent(supervisor);
 return managing!==null&&isLiveBot(managing,clock())?{id:supervisor}:null;
}
