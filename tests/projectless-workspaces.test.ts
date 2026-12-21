import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {OfficialClient,routedClientConfig} from '../src/official-client.ts';

// Paseo 0.22 hides projectless workspaces, their agents and their attention
// events from clients that do not advertise projectless_workspaces. A managed
// workspace ($PASEO_HOME/workspaces/<id>) carries null project fields.
const agent={id:'scratch-agent',provider:'claude',cwd:'/paseo-home/workspaces/wks_scratch',model:null,
 createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z',lastUserMessageAt:null,status:'idle',
 capabilities:{supportsStreaming:true,supportsSessionPersistence:true,supportsDynamicModes:false,supportsMcpServers:false,supportsReasoningStream:false,supportsToolInvocations:true},
 currentModeId:null,availableModes:[],pendingPermissions:[],persistence:null,title:'Scratch task',workspaceId:'wks_scratch'};
const workspace={id:'wks_scratch',projectId:null,projectDisplayName:null,projectRootPath:null,projectKind:null,
 workspaceDirectory:'/paseo-home/workspaces/wks_scratch',workspaceKind:'directory',name:'scratch',title:'Scratch',status:'done',activityAt:null};

test('a projectless workspace and its agent stay visible to the companion',{timeout:20000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),'moremote-projectless-'));
 const server=new WebSocketServer({host:'127.0.0.1',port:0});
 let official:OfficialClient|undefined;
 t.after(async()=>{
  for(const socket of server.clients)socket.terminate();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  await official?.sdk.close().catch(()=>{});
  await rm(dir,{recursive:true,force:true});
 });
 await once(server,'listening');
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const hellos:any[]=[];
 server.on('connection',socket=>{
  const reply=(message:unknown)=>socket.send(JSON.stringify({type:'session',message}));
  socket.on('message',data=>{
   const frame=JSON.parse(data.toString());
   if(frame.type==='hello'){
    hellos.push(frame);
    reply({type:'status',payload:{status:'server_info',serverId:'synthetic-daemon',hostname:'Synthetic host',version:'0.22.1',
     features:{explicitEventSubscriptions:true,ownedSubscriptions:true,projectlessWorkspaces:true}}});
    return;
   }
   if(frame.type!=='session')return;
   const m=frame.message,visible=hellos.at(-1)?.capabilities?.projectless_workspaces===true;
   const page={nextCursor:null,prevCursor:null,hasMore:false};
   if(m.type==='session.events.set_subscription.request')reply({type:'session.events.set_subscription.response',payload:{requestId:m.requestId,subscriptionId:'synthetic-subscription'}});
   else if(m.type==='fetch_agent_request')reply({type:'fetch_agent_response',payload:{requestId:m.requestId,agent:null,project:null,error:null}});
   else if(m.type==='fetch_agents_request')reply({type:'fetch_agents_response',payload:{requestId:m.requestId,...(m.subscribe?{subscriptionId:'synthetic-agents'}:{}),
    entries:visible?[{agent,project:null}]:[],pageInfo:page}});
   else if(m.type==='fetch_workspaces_request')reply({type:'fetch_workspaces_response',payload:{requestId:m.requestId,...(m.subscribe?{subscriptionId:'synthetic-workspaces'}:{}),
    entries:visible?[workspace]:[],pageInfo:page}});
   else if(m.type==='subscription.release.request')reply({type:'subscription.release.response',payload:{requestId:m.requestId,subscriptionId:m.subscriptionId}});
  });
 });
 official=new OfficialClient({version:1,clientId:'moremote-cli-projectless-test',target:'tcp://127.0.0.1:'+address.port+'?password=synthetic',
  paseoHome:dir,allowLoopbackHttp:true,cloudEnabled:false,pairs:[]});
 await official.connect();
 assert.equal(hellos[0]?.capabilities?.projectless_workspaces,true,'the companion must opt in to projectless workspaces');

 await official.snapshot();
 official.setLiveActivityEnabled(true);
 for(let i=0;i<100&&!official.liveActivitySnapshot()?.workspaces.length;i++){
  await official.sdk.fetchAgent({agentId:'synthetic-barrier',timeout:2000});await sleep(20);
 }
 const live=official.liveActivitySnapshot();
 assert.deepEqual(live?.agents.map(value=>value.id),[agent.id]);
 assert.deepEqual(live?.workspaces,[{id:workspace.id,title:'Scratch'}]);
});

test('reads routed to a linked host opt in to projectless workspaces too',()=>{
 const config=routedClientConfig('scope',undefined);
 assert.equal((config.capabilities as Record<string,unknown>).projectless_workspaces,true);
});
