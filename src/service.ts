import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash,randomUUID } from 'node:crypto';
import { join,dirname,win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir,userInfo,tmpdir } from 'node:os';
import { constants,readFileSync } from 'node:fs';
import { mkdir,readFile,copyFile,unlink,access,lstat,open,rename,link,mkdtemp,rm,realpath } from 'node:fs/promises';
import {privateDirectory,privateManagedDirectory} from './config.js';
import {windowsLoginRecoverySettings,windowsLoginRecoveryMigration,windowsNotificationTask,windowsTaskComparison} from './windows-login-recovery.js';
import {posixDefinition,stockPosixDefinition,xml} from './service-definition.js';
import {hasCode} from './resources.js';
import {PACKAGE,exactVersion,updateLock} from './update-state.js';
const taskName='\\MoRemoteCLI';
function windowsArg(s:string){return '"'+s.replace(/(\\*)"/g,'$1$1\\"').replace(/(\\+)$/,'$1$1')+'"'}
const windowsLauncherSource=fileURLToPath(new URL('../bin/moremote-windows-service.cs',import.meta.url));
const windowsServiceOwnerName='moremote-windows-service-owner.cjs';
const windowsServiceOwnerSource=fileURLToPath(new URL('../bin/'+windowsServiceOwnerName,import.meta.url));
function windowsServiceLauncher(data:string){
 const version=createHash('sha256').update(readFileSync(windowsLauncherSource)).update(readFileSync(windowsServiceOwnerSource)).digest('hex').slice(0,16);
 return join(data,'managed','windows-launcher-'+version,'moremote-service.exe');
}
function windowsServiceAction(data:string,node:string,args:string) {
 return {command:windowsServiceLauncher(data),args:`${windowsArg(node)} ${args}`};
}
async function verifyWindowsLauncher(data:string){
 if(process.platform!=='win32')return;
 const launcher=windowsServiceLauncher(data),target=dirname(launcher),managed=dirname(target);
 await privateManagedDirectory(managed);
 try{
  await directory(target);await regular(launcher);await regular(join(target,windowsServiceOwnerName));
 }catch(error){
  if(!missing(error))throw error;
  const microsoft=win32.join(process.env.SystemRoot||'C:\\Windows','Microsoft.NET');
  const compilers=['Framework64','Framework'].map(folder=>win32.join(microsoft,folder,'v4.0.30319','csc.exe'));
  let compiler:string|undefined;
  for(const candidate of compilers){
   try{await access(candidate);compiler=candidate;break}catch(error){if(!missing(error))throw error}
  }
  if(!compiler)throw Error('WINDOWS_SERVICE_COMPILER_UNAVAILABLE');
  const staging=await mkdtemp(join(managed,'.windows-launcher-'));
  try{
   const binary=join(staging,'moremote-service.exe');
   await command(compiler,['/nologo','/target:winexe','/platform:anycpu','/out:'+binary,windowsLauncherSource],true,15000);
   await regular(binary);
   await copyFile(windowsServiceOwnerSource,join(staging,windowsServiceOwnerName),constants.COPYFILE_EXCL);
   try{await rename(staging,target)}
   catch(error){
    // A concurrent first installer may publish the same version first.
    if(!hasCode(error,'EEXIST')&&!hasCode(error,'ENOTEMPTY')&&!hasCode(error,'EPERM'))throw error;
    await directory(target);await regular(launcher);await regular(join(target,windowsServiceOwnerName));
   }
  }finally{await rm(staging,{recursive:true,force:true})}
 }
 await command(launcher,['probe'],true,8000);
}
export interface ServiceDefinition{path:string;content:string;platform:string;entry:string}
export interface ServiceInstallResult{lingerEnabled:boolean|null}
export function serviceDefinition(platform:string,home:string,node:string,entry:string,data:string,env:NodeJS.ProcessEnv=process.env):ServiceDefinition{
 const marker='Managed by moremote-cli; per-user ownership v1; owner='+createHash('sha256').update(data).digest('hex');
 if(platform==='darwin'||platform==='linux'){
  const path=platform==='darwin'?join(home,'Library','LaunchAgents','com.moremote.cli.plist'):
   join(env.XDG_CONFIG_HOME||join(home,'.config'),'systemd','user','moremote-cli.service');
  return {platform,entry,path,content:posixDefinition(platform,marker,[node,entry,'run','--data-dir',data],env)};
 }
 if(platform==='win32'){
  const action=windowsServiceAction(data,node,[entry,'run','--data-dir',data].map(windowsArg).join(' '));
  return {platform,entry,path:join(data,'moremote-cli-task.xml'),content:'<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><RegistrationInfo><Description>'+marker+'</Description></RegistrationInfo><Triggers><LogonTrigger><UserId>'+xml(userInfo().username)+'</UserId><Enabled>true</Enabled></LogonTrigger></Triggers><Principals><Principal id="CurrentUser"><UserId>'+xml(userInfo().username)+'</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>'+windowsLoginRecoverySettings+'<ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Enabled>true</Enabled></Settings><Actions Context="CurrentUser"><Exec><Command>'+xml(action.command)+'</Command><Arguments>'+xml(action.args)+'</Arguments></Exec></Actions></Task>'};
 }
 throw Error('UNSUPPORTED_SERVICE_PLATFORM');
}
class CommandFailure extends Error{
 constructor(readonly program:string,readonly status:number|null,readonly output:string){super('COMMAND_FAILED_'+program+'_'+status)}
}
export function command(program:string,args:string[],capture=true,timeout=120000):Promise<string>{
 const {promise,resolve,reject}=Promise.withResolvers<string>();
 const child=spawn(program,args,{stdio:capture?['ignore','pipe','pipe']:'inherit',shell:false,windowsHide:true});
 let timedOut=false;const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},timeout);timer.unref();
 let output='',tooLarge=false;
 if(capture)for(const stream of [child.stdout,child.stderr])stream?.on('data',chunk=>{
  output+=chunk;if(output.length>65536){tooLarge=true;child.kill()}
 });
 child.once('error',error=>{clearTimeout(timer);reject(error)});
 child.once('close',code=>{clearTimeout(timer);timedOut?reject(Error('COMMAND_TIMEOUT')):tooLarge?reject(Error('COMMAND_OUTPUT_LIMIT')):code===0?resolve(output):reject(new CommandFailure(program,code,output))});
 return promise;
}
function missing(error:unknown){return error instanceof Error&&'code' in error&&error.code==='ENOENT'}
function marker(def:ServiceDefinition){
 const value=def.content.match(/Managed by moremote-cli; per-user ownership v1; owner=[0-9a-f]{64}/)?.[0];
 if(!value)throw Error('INVALID_SERVICE_DEFINITION');return value;
}
async function ownedFile(def:ServiceDefinition){
 let stat;
 try{stat=await lstat(def.path)}catch(error){if(missing(error))return undefined;throw error}
 if(!stat.isFile()||stat.isSymbolicLink()||(process.getuid&&stat.uid!==process.getuid()))throw Error('FOREIGN_SERVICE_FILE');
 const handle=await open(def.path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const actual=await handle.stat();
  if(actual.dev!==stat.dev||actual.ino!==stat.ino)throw Error('FOREIGN_SERVICE_FILE');
  const content=await handle.readFile(def.platform==='win32'?'utf16le':'utf8');
  if(!content.includes(marker(def)))throw Error('FOREIGN_SERVICE_FILE');
  return {dev:stat.dev,ino:stat.ino,content};
 }finally{await handle.close()}
}
export interface ServiceStatus{owned:boolean;registration:'registered'|'absent'|'unknown';error?:string}
const windowsQuery="$ErrorActionPreference='Stop'; try { $task=Get-ScheduledTask -TaskName 'MoRemoteCLI' -TaskPath '\\' -ErrorAction Stop; Export-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath } catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { exit 3 }; exit 1 }";
function xmlValue(content:string,element:string){
 const value=content.match(new RegExp('<'+element+'(?:\\s[^>]*)?>([\\s\\S]*?)</'+element+'>'))?.[1];
 return value?.replaceAll('&quot;','"').replaceAll('&apos;',"'").replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');
}
async function sameRegistrationPath(actual:string|undefined,expected:string){
 if(actual===expected)return true;
 if(!actual)return false;
 try{
  const [loaded,file]=await Promise.all([lstat(actual),lstat(expected)]);
  return loaded.isFile()&&!loaded.isSymbolicLink()&&file.isFile()&&!file.isSymbolicLink()
   &&loaded.dev===file.dev&&loaded.ino===file.ino
   &&await realpath(actual)===await realpath(expected);
 }catch{return false}
}
async function registration(def:ServiceDefinition,content:string|undefined,checkEdits=false):Promise<'registered'|'absent'>{
 if(def.platform==='darwin'){
  let raw:string;
  try{raw=await command('launchctl',['print','gui/'+process.getuid!()+'/com.moremote.cli'],true)}
  catch(error){
   if(error instanceof CommandFailure&&error.status===113&&/Could not find service/.test(error.output))return 'absent';
   throw error;
  }
  const path=raw.match(/^\s*path = (.+)\s*$/m)?.[1]?.trim();
  if(!await sameRegistrationPath(path,def.path))throw Error('FOREIGN_SERVICE_REGISTRATION');
 }else if(def.platform==='linux'){
  const raw=await command('systemctl',['--user','show','moremote-cli.service','--property=FragmentPath,LoadState,ActiveState'],true);
  const path=raw.match(/^FragmentPath=(.*)$/m)?.[1],load=raw.match(/^LoadState=(.*)$/m)?.[1];
  if(path===''&&load==='not-found')return 'absent';
  if(!await sameRegistrationPath(path,def.path))throw Error(path?'FOREIGN_SERVICE_REGISTRATION':'SERVICE_MANAGER_INVALID_RESPONSE');
 }else if(def.platform==='win32'){
  let raw:string;
  try{raw=await command('powershell.exe',['-NoProfile','-NonInteractive','-Command',windowsQuery],true)}
  catch(error){if(error instanceof CommandFailure&&error.status===3)return 'absent';throw error}
  const executable=xmlValue(raw,'Command'),args=xmlValue(raw,'Arguments');
  if(!raw.includes(marker(def))||!executable||!args)throw Error('FOREIGN_SERVICE_REGISTRATION');
  const matches=(expected:string)=>executable===xmlValue(expected,'Command')&&args===xmlValue(expected,'Arguments');
  let expected=content??def.content;
  if(!matches(expected)){
   // Scheduler may have committed the action before the matching local
   // record was published. Recognize only the exact deterministic successor.
   const migration=content&&windowsMigration(def,content);
   if(!migration||!matches(migration.target.content))throw Error('FOREIGN_SERVICE_REGISTRATION');
   expected=migration.target.content;
  }
  if(checkEdits&&raw.trim()!==expected){
   const receipt=await runWindowsScript(windowsTaskComparison(expected));
   if(receipt.trim()!=='MOREMOTE_TASK_UNCHANGED')throw Error('SERVICE_DEFINITION_MODIFIED');
  }
 }else throw Error('UNSUPPORTED_SERVICE_PLATFORM');
 return 'registered';
}
async function withWindowsTaskLock<T>(def:ServiceDefinition,work:()=>Promise<T>):Promise<T>{
 if(def.platform!=='win32'||process.platform!=='win32'||!await ownedFile(def))return work();
 const dir=dirname(def.path);
 await privateManagedDirectory(join(dir,'managed'));
 for(let attempt=0;;attempt++){
  try{return await updateLock(dir,work,'windows-task')}
  catch(error){
   if(attempt>=32||!(error instanceof Error)||error.message!=='UPDATE_BUSY')throw error;
   await sleep(250);
  }
 }
}
function withWindowsAction(content:string,executable:string,args:string){
 return content
  .replace(/<Command>.*?<\/Command>/,()=>'<Command>'+xml(executable)+'</Command>')
  .replace(/<Arguments>.*?<\/Arguments>/,()=>'<Arguments>'+xml(args)+'</Arguments>');
}
function windowsMigration(def:ServiceDefinition,content:string){
  const executable=xmlValue(content,'Command'),args=xmlValue(content,'Arguments');
  if(!executable||!args)return;
  const current=withWindowsAction(def.content,executable,args);
  const legacy=current.replace(windowsLoginRecoverySettings,'');
  if(content!==legacy&&content!==current)return;

  const entry=args.match(/^"([^"]+)" /)?.[1];
  const directNode=win32.isAbsolute(executable)&&win32.basename(executable).toLowerCase()==='node.exe';
  const retainedEntry=entry&&win32.isAbsolute(entry)&&
   ['moremote-cli.js','moremote-service.js'].includes(win32.basename(entry).toLowerCase())&&
   args===[entry,'run','--data-dir',dirname(def.path)].map(windowsArg).join(' ');
  if(!directNode||!retainedEntry)return;

  // The retained entry and its arguments stay identical across the action update.
  const data=dirname(def.path);
  const action=windowsServiceAction(data,executable,args);
  const target={...def,content:withWindowsAction(current,action.command,action.args)};
  return {legacy,target};
}
function runWindowsScript(script:string){
 return command('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],true,8000);
}
export async function migrateWindowsLoginRecovery(def:ServiceDefinition):Promise<void>{
 if(def.platform!=='win32')return;
 await withWindowsTaskLock(def,async()=>{
  const file=await ownedFile(def);
  if(!file)return;
  const migration=windowsMigration(def,file.content);
  if(!migration)return;
  const {legacy,target}=migration;
  await verifyWindowsLauncher(dirname(def.path));
  const script=windowsLoginRecoveryMigration(legacy,target.content);
  const receipt=await runWindowsScript(script);
  // A later run can finish publishing the record if the native update happened
  // before an interruption. Foreign or customized native tasks return no receipt.
  if(receipt.trim()==='MOREMOTE_TASK_WINDOWLESS')await writeDefinition(target,file.content);
 });
}
export async function serviceStatus(def:ServiceDefinition):Promise<ServiceStatus>{
 const file=await ownedFile(def);
 try{return {owned:!!file,registration:await registration(def,file?.content)}}
 catch(error){
  if(error instanceof Error&&(error.message.startsWith('FOREIGN_')||error.message==='UNSUPPORTED_SERVICE_PLATFORM'))throw error;
  return {owned:!!file,registration:'unknown',error:missing(error)?'SERVICE_MANAGER_UNAVAILABLE':'SERVICE_MANAGER_FAILED'};
 }
}
function requireKnown(status:ServiceStatus){
 if(status.registration==='unknown')throw Error('SERVICE_MANAGER_UNKNOWN');
 if(status.registration==='registered'&&!status.owned)throw Error('FOREIGN_SERVICE_REGISTRATION');
}
async function writeDefinition(def:ServiceDefinition,expectedContent:string|null){
 const original=await ownedFile(def);
 if((original?.content??null)!==expectedContent)throw Error('SERVICE_FILE_CHANGED');
 await mkdir(dirname(def.path),{recursive:true,mode:0o700});
 // A crashed migration must not leave an unknown XML file in the state
 // root. Retained versions only inspect the ownership of the managed subtree.
 let staging = dirname(def.path);
 if(def.platform==='win32'){
  staging=join(staging,'managed');
  await privateManagedDirectory(staging);
 }
 const temp=join(staging,'moremote-service-'+randomUUID()+'.tmp');
 const handle=await open(temp,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
 try{
  // Retained public runtimes read this ownership file without stripping a BOM.
  // The native-only import below supplies the scheduler's required byte order.
  try{await handle.writeFile(def.content,def.platform==='win32'?'utf16le':'utf8');await handle.sync()}finally{await handle.close()}
  const current=await ownedFile(def);
  if(original){
   if(!current||current.dev!==original.dev||current.ino!==original.ino||current.content!==original.content)throw Error('SERVICE_FILE_CHANGED');
   await rename(temp,def.path);
  }else{
   if(current)throw Error('SERVICE_FILE_CHANGED');
   // Atomic no-clobber publication for an absent destination; replacement above
   // uses rename only after checking the existing owned file.
   await link(temp,def.path);
  }
 }finally{await rm(temp,{force:true})}
}
export async function windowsTaskLevel(def:ServiceDefinition) {
 if(process.platform!=='win32'||def.platform!=='win32')throw Error('WINDOWS_REQUIRED');
 const status=await serviceStatus(def);
 if(status.registration==='absent')return 'absent' as const;
 const file=await ownedFile(def);
 if(status.registration!=='registered'||!file||file.content!==def.content)return 'modified' as const;
 const level=(await runWindowsScript(windowsNotificationTask(def.content))).trim();
 return level==='limited'||level==='highest'?level:'modified' as const;
}

export async function promoteWindowsTask(def:ServiceDefinition,next:ServiceDefinition){
 await withWindowsTaskLock(def,async()=>{
  if(await windowsTaskLevel(def)!=='limited')throw Error('SERVICE_DEFINITION_MODIFIED');
  if(next.path!==def.path||next.platform!=='win32')throw Error('SERVICE_DEFINITION_MODIFIED');
  await verifyWindowsLauncher(dirname(next.path));
  const result=await runWindowsScript(windowsNotificationTask(def.content,next.content));
  if(result.trim()!=='highest')throw Error('TASK_ELEVATION_FAILED');
  if(def.content!==next.content)await writeDefinition(next,def.content);
  if(await windowsTaskLevel(next)!=='highest')throw Error('TASK_ELEVATION_FAILED');
 });
}

async function registerWindowsService(def:ServiceDefinition,highest:boolean){
 // Keep native import bytes outside the shared state consumed by old runtimes.
 const temporary=await mkdtemp(join(tmpdir(),'moremote-cli-task-')),path=join(temporary,'task.xml');
 try{
  const handle=await open(path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
  const xml=highest?def.content.replace('<RunLevel>LeastPrivilege</RunLevel>','<RunLevel>HighestAvailable</RunLevel>'):def.content;
  try{await handle.writeFile('\uFEFF'+xml,'utf16le');await handle.sync()}finally{await handle.close()}
  await command('schtasks',['/Create','/TN',taskName,'/XML',path,'/F']);
  if(highest&&await windowsTaskLevel(def)!=='highest')throw Error('TASK_ELEVATION_FAILED');
 }finally{await rm(temporary,{recursive:true,force:true})}
 // Never leave the native-import copy present when the retained runtime starts.
 await command('schtasks',['/Run','/TN',taskName]);
}
// Check before setup stops the existing service, and again at publication.
export async function assertServiceRewritable(def:ServiceDefinition,allowHighest=false){
 const file=await ownedFile(def);
 if(!file)return null;
 const {content}=file;
 const stock=def.platform==='win32'
  ? content===def.content||!!windowsMigration(def,content)||stockWindowsLauncher(def,content)
  : stockPosixDefinition(def.platform,def.content,content);
 if(!stock)throw Error('SERVICE_DEFINITION_MODIFIED');
 if(def.platform==='win32'){
  // Setup may have selected a new bootstrap since checking the previous
  // managed task. Compare the original stock action before replacing it.
  if(allowHighest&&await windowsTaskLevel({...def,content})==='highest')return content;
  await registration(def,content,true);
 }
 return content;
}

function stockWindowsLauncher(def:ServiceDefinition,content:string){
 const command=xmlValue(content,'Command'),args=xmlValue(content,'Arguments');
 if(!command||!args)return false;
 const expected=xmlValue(def.content,'Command')!;
 const launcher=/(^|[\\/])windows-launcher-[0-9a-f]{16}([\\/]moremote-service\.exe)$/;
 if(!launcher.test(command)||command.replace(launcher,'')!==expected.replace(launcher,''))return false;
 const [,node,entry]=args.match(/^"([^"]+)" "([^"]+)" /)??[];
 return !!node&&win32.isAbsolute(node)&&win32.basename(node).toLowerCase()==='node.exe'
  &&win32.isAbsolute(entry)&&['moremote-cli.js','moremote-service.js'].includes(win32.basename(entry).toLowerCase())
  &&args===[node,entry,'run','--data-dir',dirname(def.path)].map(windowsArg).join(' ')
  &&content===withWindowsAction(def.content,command,args);
}
type RegistrationMode='ordinary'|'highest'|'restore-limited';
export function installService(def:ServiceDefinition,mode:RegistrationMode='ordinary'):Promise<ServiceInstallResult>{
 return withWindowsTaskLock(def,()=>installRegistration(def,mode));
}
async function installRegistration(def:ServiceDefinition,mode:RegistrationMode):Promise<ServiceInstallResult>{
 const status=await serviceStatus(def);requireKnown(status);
 const expected=await assertServiceRewritable(def,mode!=='ordinary');
 await access(def.entry);
 if(def.platform==='win32')await verifyWindowsLauncher(dirname(def.path));
 if(status.registration==='registered')await stopRegistration(def);
 await writeDefinition(def,expected);
 if(def.platform==='darwin'){await command('launchctl',['bootstrap','gui/'+process.getuid!(),def.path]);return {lingerEnabled:null}}
 if(def.platform==='linux'){
  await command('systemctl',['--user','daemon-reload']);
  await command('systemctl',['--user','enable','--now','moremote-cli.service']);
  try{
   await command('loginctl',['--no-ask-password','enable-linger',userInfo().username],true,5000);
   return {lingerEnabled:true};
  }catch(error){
   return {lingerEnabled:missing(error)?null:false};
  }
 }
 await registerWindowsService(def,mode==='highest');return {lingerEnabled:null};
}
export function stopService(def:ServiceDefinition):Promise<void>{
 return withWindowsTaskLock(def,()=>stopRegistration(def));
}
async function stopRegistration(def:ServiceDefinition){
 const status=await serviceStatus(def);requireKnown(status);
 if(status.registration==='absent')return;
 if(def.platform==='darwin')await command('launchctl',['bootout','gui/'+process.getuid!()+'/com.moremote.cli']);
 else if(def.platform==='linux')await command('systemctl',['--user','stop','moremote-cli.service']);
 else await command('schtasks',['/End','/TN',taskName]);
}
export function removeService(def:ServiceDefinition):Promise<void>{
 return withWindowsTaskLock(def,()=>removeRegistration(def));
}
async function removeRegistration(def:ServiceDefinition){
 const status=await serviceStatus(def);requireKnown(status);
 if(status.registration==='registered'){
  if(def.platform==='linux')await command('systemctl',['--user','disable','--now','moremote-cli.service']);
  else if(def.platform==='darwin')await stopRegistration(def);
  else await command('schtasks',['/Delete','/TN',taskName,'/F']);
 }
 if(!status.owned)return;
 if(!await ownedFile(def))throw Error('SERVICE_FILE_CHANGED');
 await unlink(def.path);
 if(def.platform==='linux')await command('systemctl',['--user','daemon-reload']);
}
async function directory(path:string){
 const stat=await lstat(path);
 if(!stat.isDirectory()||stat.isSymbolicLink()||process.getuid&&stat.uid!==process.getuid())throw Error('FOREIGN_MANAGED_DIRECTORY');
}
async function regular(path:string){
 const stat=await lstat(path);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||process.getuid&&stat.uid!==process.getuid())throw Error('INVALID_MANAGED_INSTALL');
}
async function verifiedEntry(prefix:string,version:string){
 for(const path of [prefix,join(prefix,'node_modules'),join(prefix,'node_modules','@moxuli'),join(prefix,'node_modules','@moxuli','moremote')])await directory(path);
 const root=join(prefix,'node_modules','@moxuli','moremote'),manifest=join(root,'package.json');
 await regular(manifest);
 const pkg:unknown=JSON.parse(await readFile(manifest,'utf8'));
 if(typeof pkg!=='object'||pkg===null||!('name' in pkg)||pkg.name!==PACKAGE||!('version' in pkg)||pkg.version!==version)throw Error('UPDATE_IDENTITY_MISMATCH');
 for(const path of [join(root,'bin'),join(root,'dist')])await directory(path);
 const entry=join(root,'bin','moremote-cli.js');
 await regular(entry);await regular(join(root,'dist','cli.js'));return entry;
}
export async function managedEntry(dir:string,version:string){
 exactVersion(version);
 await directory(join(dir,'managed'));await directory(join(dir,'managed','versions'));
 return verifiedEntry(join(dir,'managed','versions',version),version);
}
export async function updatePackage(dir:string,version:string){
 exactVersion(version);await privateDirectory(dir);await privateManagedDirectory(join(dir,'managed'));await privateManagedDirectory(join(dir,'managed','versions'));
 return updateLock(dir,()=>stagePackage(dir,version));
}
// Caller holds the updater writer lock through installation and state publication.
export async function stagePackage(dir:string,version:string){
 exactVersion(version);
 const managed=join(dir,'managed'),versions=join(managed,'versions'),destination=join(versions,version);
 await privateManagedDirectory(managed);await privateManagedDirectory(versions);
 let exists=true;
 try{await lstat(destination)}catch(error){if(missing(error))exists=false;else throw error}
 if(exists)return managedEntry(dir,version);
 const candidates=[process.env.npm_execpath,join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js'),join(dirname(process.execPath),'..','lib','node_modules','npm','bin','npm-cli.js')].filter((p):p is string=>!!p&&p.endsWith('npm-cli.js'));
 let npmCli:string|undefined;
 for(const path of candidates){try{await access(path);npmCli=path;break}catch{}}
 if(!npmCli)throw Error('NPM_CLI_NOT_FOUND');
 const staging=await mkdtemp(join(versions,'.install-'));
 try{
  await command(process.execPath,[npmCli,'install','--prefix',staging,'--ignore-scripts','--no-audit','--no-fund','--save-exact','--fetch-retries=0','--fetch-timeout=60000','--registry=https://registry.npmjs.org','--@moxuli:registry=https://registry.npmjs.org',PACKAGE+'@'+version],true,120000);
  await verifiedEntry(staging,version);
  await rename(staging,destination);
  return managedEntry(dir,version);
 }finally{await rm(staging,{recursive:true,force:true})}
}
export function currentDefinition(entry:string,dir:string){return serviceDefinition(process.platform,homedir(),process.execPath,entry,dir)}
