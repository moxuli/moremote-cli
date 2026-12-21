import {createHash} from 'node:crypto';
import {Agent} from 'node:http';
import {createConnection} from 'node:net';
import {uptime} from 'node:os';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import {createHostClient, parseHostTarget} from '@getpaseo/client/node';
import {getDaemonAuthFailureReason} from '@getpaseo/client/internal/daemon-client';
import {CLIENT_CAPS} from '@getpaseo/protocol/client-capabilities';
import {normalizeLoopbackToLocalhost, parseConnectionUri} from '@getpaseo/protocol/daemon-endpoints';
import type {Config} from './config.js';
import {currentLinuxBootId} from './paseo-startup.js';
import {hasCode, inspectResource, readPrivateText} from './resources.js';

type RecordFields = Record<string, unknown>;

function readRecord(home:string, file:string):RecordFields {
  const value = JSON.parse(readPrivateText(join(home,file),65536,'utf8',false).text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('INVALID_OFFICIAL_PID');
  return value;
}

// An older supervisor can discard the upgraded worker's ownerEndpoint.
// Only use the matching live worker's private compatibility record.
function workerRecord(home:string, lock:RecordFields) {
  if (!lock.listen || !lock.serverId || !Number.isSafeInteger(lock.pid)) return;
  let worker:RecordFields;
  try { worker = readRecord(home,'worker-owner-endpoint.json'); }
  catch (error) { if (hasCode(error,'ENOENT')) return; throw error; }
  if (worker.supervisorPid !== lock.pid || worker.serverId !== lock.serverId ||
      typeof worker.pid !== 'number' || !Number.isSafeInteger(worker.pid) || worker.pid <= 1 ||
      typeof worker.startedAt !== 'string') return;
  const start = Date.parse(worker.startedAt);
  if (!Number.isFinite(start)) return;
  const boot = currentLinuxBootId();
  if (boot && worker.bootId) {
    if (boot !== worker.bootId || (lock.bootId && lock.bootId !== boot)) return;
  } else if (start < Date.now()-uptime()*1000-5000) return;
  try { process.kill(worker.pid,0); } catch (error) {
    if(process.platform!=='win32'||!hasCode(error,'EPERM'))return;
  }
  return worker;
}

const ownerPipe = /^\\\\\.\\pipe\\paseo-owner-[0-9a-f]{32}$/;

// Use the supervised worker, including in-place upgrades where the
// supervisor has a different start time. No remote or explicit targets.
export function windowsOwner(config:Config) {
  if (config.target) return;
  const lock=readRecord(config.paseoHome,'paseo.pid');
  const worker=workerRecord(config.paseoHome,lock);
  const endpoint=lock.ownerEndpoint??worker?.ownerEndpoint;
  if (typeof endpoint!=='string'||!ownerPipe.test(endpoint)||
      (worker&&worker.ownerEndpoint!==endpoint)||typeof lock.serverId!=='string'||!lock.serverId||
      (config.daemonServerId&&config.daemonServerId!==lock.serverId)) return;
  const pid=worker?.pid??lock.pid;
  if(typeof pid!=='number'||!Number.isSafeInteger(pid)||pid<=1||pid>0x7fffffff)return;
  const fingerprint=createHash('sha256').update(JSON.stringify([pid,endpoint,lock.serverId])).digest('hex');
  return {pid,fingerprint,serverId:lock.serverId};
}

function checkOwnerEndpoint(home:string, endpoint:unknown):string {
  if (typeof endpoint === 'string') {
    if (process.platform === 'win32') {
      if (ownerPipe.test(endpoint)) return endpoint;
    } else {
      const hash = createHash('sha256').update(resolve(home)).digest('hex').slice(0,16);
      if (isAbsolute(endpoint) && Buffer.byteLength(endpoint) <= 103 &&
          basename(endpoint) === 'owner-' + hash + '.sock') {
        inspectResource(dirname(endpoint),'directory');
        inspectResource(endpoint,'socket');
        return endpoint;
      }
    }
  }
  throw Error('INVALID_PASEO_OWNER_ENDPOINT');
}

// ws discards socketPath for ws:// URLs, including the pinned SDK's
// Windows pipe transport. Supply an IPC-only dialer on both platforms.
class OwnerAgent extends Agent {
  constructor(private readonly endpoint:string) { super(); }
  denied = false;
  get isOwnerPipe() { return ownerPipe.test(this.endpoint); }
  override createConnection() {
    this.denied = false;
    const socket = createConnection({path:this.endpoint});
    // Capture the kernel result before the SDK converts it into a disconnect.
    // A later error on a successfully opened pipe is not a dial failure.
    const onError = (error:Error) => {
      this.denied = hasCode(error,'EPERM') || hasCode(error,'EACCES');
    };
    socket.once('error',onError);
    socket.once('connect',()=>socket.off('error',onError));
    return socket;
  }
}

function ipcConnection(endpoint:string) {
  const agent = new OwnerAgent(endpoint);
  // Only the WebSocket path and Host header come from this URL.
  return {target:'ws://localhost/ws',auth:{webSocketAgent:()=>agent},agent};
}

function listener(lock:RecordFields) {
  if (typeof lock.listen !== 'string' || !lock.listen || lock.listen.length > 4096) throw Error('INVALID_OFFICIAL_PID');
  return lock.listen;
}
function normalizeTarget(target:string):string|null{try{const t=target.trim();if(t.startsWith('tcp://')){const p=parseConnectionUri(t);return normalizeLoopbackToLocalhost(p.isIpv6?'['+p.host+']:'+p.port:p.host+':'+p.port)}if(t.startsWith('unix://')||t.startsWith('pipe://'))return t;if(t.startsWith('/'))return 'unix://'+t;if(t.startsWith('\\\\.\\pipe\\'))return 'pipe://'+t;if(/^\d+$/.test(t))return 'localhost:'+t;return normalizeLoopbackToLocalhost(t)}catch{return null}}

function legacyCredential(home:string, target:string) {
  try {
    const selected = normalizeTarget(target);
    if (!selected || selected !== normalizeTarget(listener(readRecord(home,'paseo.pid')))) return;
    const token = readPrivateText(join(home,'local-credential'),256,'utf8',false).text.trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
  } catch { return; }
}

export function paseoConnection(config:Config, localOnly=false) {
  const home = config.paseoHome;
  const lock = !config.target || localOnly ? readRecord(home,'paseo.pid') : undefined;
  if (!config.target && lock) {
    const endpoint = lock.ownerEndpoint ?? workerRecord(home,lock)?.ownerEndpoint;
    if (endpoint !== undefined) {
      return {...ipcConnection(checkOwnerEndpoint(home,endpoint)),transport:'owner-ipc'} as const;
    }
  }
  const target = config.target || listener(lock!);
  const selected = parseHostTarget(target);
  if (localOnly) {
    const local = parseHostTarget(listener(lock!));
    if (local.kind !== 'socket' || selected.kind !== 'socket' || local.offer || selected.offer ||
        selected.url !== local.url || selected.socketPath !== local.socketPath) throw Error('LOCAL_PASEO_REQUIRED');
  }
  const password = selected.password || process.env.PASEO_PASSWORD;
  const auth = password ? {password} : {localCredential:()=>legacyCredential(home,target)};
  if (selected.kind === 'socket' && selected.socketPath && selected.url.startsWith('ws:')) {
    const path = selected.socketPath;
    if (process.platform !== 'win32' || !/^\\\\\.\\pipe\\[^\\/:\x00-\x1f]+$/.test(path)) throw Error('INVALID_PASEO_PIPE');
    const ipc = ipcConnection(path);
    return {...ipc,auth:{...ipc.auth,...(ownerPipe.test(path)?{}:auth)},
      transport:config.target?'explicit':'listener'} as const;
  }
  return {target,auth,transport:config.target?'explicit':'listener'} as const;
}

/** Paseo 0.22 hides projectless workspaces, their agents and their attention from
 * clients that do not opt in; every connection, routed ones included, sends this.
 * Older daemons ignore it. */
export const PASEO_CLIENT_CAPABILITIES=Object.freeze({[CLIENT_CAPS.projectlessWorkspaces]:true});

export function openPaseo(connection:ReturnType<typeof paseoConnection>, clientId:string, timeout:number) {
  // The SDK takes the pre-0.22 local credential as a string. Read it when each
  // connection opens: a restarted daemon rotates the file, and reconnect is off.
  const {localCredential, ...auth} = connection.auth as typeof connection.auth & {localCredential?:()=>string|undefined};
  const legacyLocalCredential = localCredential?.();
  const sdk = createHostClient(connection.target,{
    clientId,clientType:'cli',appVersion:'moremote-cli/0.1.0',...auth,
    ...(legacyLocalCredential ? {legacyLocalCredential} : {}),
    capabilities:PASEO_CLIENT_CAPABILITIES,
    reconnect:{enabled:false},connectTimeoutMs:timeout,logger:{debug(){},info(){},warn(){},error(){}},
  });
  return {sdk, async connect() {
    try { await sdk.connect(); }
    catch (error) {
      if ('agent' in connection && connection.agent.denied &&
          (connection.transport === 'owner-ipc' || connection.agent.isOwnerPipe)) {
        throw new OwnerAccessDenied();
      }
      throw error;
    }
  }};
}

export const ownerAccessCode = 'PASEO_OWNER_IPC_ACCESS_DENIED';
class OwnerAccessDenied extends Error {
  constructor() { super(ownerAccessCode); }
}

export function accessHint(code:unknown) {
  return code === ownerAccessCode ? {
    hint: 'Access to the local Paseo socket was denied. If Paseo runs as administrator on Windows, the companion needs the same privileges. Otherwise check socket permissions.',
  } : {};
}

export function paseoAuthError(error:unknown) {
  if (error instanceof OwnerAccessDenied) return ownerAccessCode;
  switch (getDaemonAuthFailureReason(error)) {
    case 'password_required': return 'PASEO_PASSWORD_REQUIRED';
    case 'incorrect_password': return 'PASEO_INCORRECT_PASSWORD';
    default: return null;
  }
}
