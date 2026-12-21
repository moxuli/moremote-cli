import {fileURLToPath} from 'node:url';
import {setupEnrollment} from './setup.js';
import {setupServiceEntry} from './setup-upgrade.js';
import {OfficialClient} from './official-client.js';
import {assertServiceRewritable,currentDefinition,installService,stopService} from './service.js';
import {stopManagedRuntime} from './supervisor.js';

export async function installEnrollment(dir:string, beforeHighest?:()=>Promise<void>) {
 const entry=fileURLToPath(new URL('../bin/moremote-cli.js',import.meta.url));
 const definition=currentDefinition(entry,dir);
 await assertServiceRewritable(definition,!!beforeHighest);
 let preparedEntry:string|undefined;
 let lingerEnabled:boolean|null=null;
 await setupEnrollment(dir,{
  yes:true,
  stopOwned:async()=>{await stopService(definition);await stopManagedRuntime(dir)},
  authenticate:async current=>{
   const official=new OfficialClient(current);
   try{await official.connect();return {serverId:official.info()!.serverId}}
   finally{await official.close()}
  },
  prepare:async()=>{preparedEntry=await setupServiceEntry(dir,entry,!!beforeHighest)},
  install:async()=>{
   if(!preparedEntry)throw Error('SETUP_CAPABILITY_REQUIRED');
   await beforeHighest?.();
   ({lingerEnabled}=await installService(currentDefinition(preparedEntry,dir),!!beforeHighest));
  }
 });
 return lingerEnabled;
}
