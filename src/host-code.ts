import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createPrivateFile, inspectResource, removeOwnedResource, sameResource } from './resources.js';
import { createHostClient, parseHostTarget } from '@getpaseo/client/node';
import { parseConnectionOfferFromUrl } from '@getpaseo/protocol/connection-offer';
import QRCode from 'qrcode';
import type { Config } from './config.js';
import { discoverHostRoutes, type DirectRoute, type RouteOptions } from './host-routes.js';
import { localListen, readLocalCredentialForTarget } from './official-client.js';

export function openLocalClient(config: Config) {
  const listen = localListen(config.paseoHome);
  const target = config.target || listen;
  const selected = parseHostTarget(target);
  const local = parseHostTarget(listen);
  // Address discovery runs here. Never attach this machine's routes to a remote target.
  if (local.kind !== 'socket' || selected.kind !== 'socket' || local.offer || selected.offer ||
      selected.url !== local.url || selected.socketPath !== local.socketPath) {
    throw Error('LOCAL_PASEO_REQUIRED');
  }
  const password = selected.password || process.env.PASEO_PASSWORD;
  return createHostClient(target, {
    clientId: 'moremote-host-code-' + randomUUID(), clientType: 'cli',
    ...(password ? { password } : { localCredential: () => readLocalCredentialForTarget(config.paseoHome, target) }),
    connectTimeoutMs: 8000, reconnect: { enabled: false },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
}

function parseIdentity(url: string, serverId: string) {
  // The SDK schema projects known fields, dropping any query, password and untrusted routes.
  const offer = parseConnectionOfferFromUrl(url);
  if (!offer || offer.serverId !== serverId) throw Error('DAEMON_IDENTITY_CHANGED');
  const key = Buffer.from(offer.daemonPublicKeyB64, 'base64');
  if (key.length !== 32 || key.toString('base64') !== offer.daemonPublicKeyB64 ||
      offer.relay.endpoint.length > 260 || !/^[a-zA-Z0-9_.-]{1,256}$/.test(serverId)) {
    throw Error('INVALID_PASEO_IDENTITY');
  }
  // Apply the official host grammar to the projected endpoint as well.
  const target = parseHostTarget(offer.relay.endpoint);
  if (target.kind !== 'socket' || target.socketPath || target.offer ||
      !/^(?:[a-zA-Z0-9_.-]+|\[[0-9a-fA-F:.]+\]):[1-9]\d{0,4}$/.test(offer.relay.endpoint)) {
    throw Error('INVALID_RELAY');
  }
  return offer;
}

// The QR is not signed. The phone independently reads this short-lived
// address list through the authenticated daemon before accepting any direct
// endpoint. No key, password or pairing payload belongs in this file.
function publishRoutes(serverId: string, direct: DirectRoute[]) {
  const parent = join(homedir(), '.moremote');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = inspectResource(parent, 'directory', false, false)!;
  if (process.platform !== 'win32' && (root.mode & 0o022)) throw Error('UNSAFE_ROUTE_DIRECTORY');
  const file = join(parent, 'host-code-routes.json');
  inspectResource(file, 'file', true);
  const staging = file + '.' + randomUUID();
  const owner = createPrivateFile(staging, JSON.stringify({ v: 1, serverId, issuedAtMs: Date.now(), direct }));
  try {
    if (!sameResource(root, inspectResource(parent, 'directory', false, false)!)) throw Error('UNSAFE_ROUTE_DIRECTORY');
    renameSync(staging, file);
  } finally {
    removeOwnedResource(staging, owner);
  }
}

async function hostLink(config: Config, options: RouteOptions) {
  const client = openLocalClient(config);
  try {
    await client.connect();
    const serverId = client.getLastServerInfoMessage()?.serverId;
    if (!serverId || (config.daemonServerId && config.daemonServerId !== serverId)) {
      throw Error('DAEMON_IDENTITY_CHANGED');
    }
    const status = await client.getDaemonStatus({ timeout: 10000 });
    if (status.serverId !== serverId) throw Error('DAEMON_IDENTITY_CHANGED');
    if (status.passwordConfigured !== true) {
      throw Error(status.passwordConfigured === false ? 'PASEO_PASSWORD_REQUIRED' : 'UPGRADE_PASEO_FOR_PASSWORD_STATUS');
    }
    const direct = await discoverHostRoutes(status, options);
    const result = await client.getDaemonPairingOffer({ timeout: 8000 });
    if (!result.relayEnabled) throw Error('ENABLE_PASEO_RELAY');
    const offer = parseIdentity(result.url, serverId);
    if (direct.length) publishRoutes(serverId, direct);
    const payload = direct.length ? { ...offer, direct } : offer;
    return 'https://app.paseo.sh/#offer=' + Buffer.from(JSON.stringify(payload)).toString('base64url');
  } finally {
    await client.close().catch(() => {});
  }
}

const failures = new Set([
  'LOCAL_PASEO_REQUIRED', 'DAEMON_IDENTITY_CHANGED', 'PASEO_PASSWORD_REQUIRED',
  'UPGRADE_PASEO_FOR_PASSWORD_STATUS', 'ENABLE_PASEO_RELAY', 'TAILSCALE_LISTENER_OR_SERVE_REQUIRED',
  'PRIVATE_LAN_HOSTNAME_DENIED', 'PRIVATE_LAN_NAME_MISMATCH', 'PRIVATE_LAN_PROBE_FAILED',
  'PRIVATE_LAN_NAME_REQUIRED', 'PRIVATE_LAN_LISTENER_REQUIRED', 'INVALID_PASEO_IDENTITY', 'INVALID_RELAY',
]);

export async function showHostCode(config: Config, options: RouteOptions) {
  if (!process.stdout.isTTY) throw Error('PRIVATE_TERMINAL_REQUIRED');
  try {
    const link = await hostLink(config, options);
    const qr = await QRCode.toString(link, { type: 'terminal', small: true, errorCorrectionLevel: 'L' });
    process.stdout.write('Private host code. Scan or copy in MoRemote. Keep out of chat and logs.\n' + qr + '\n' + link + '\n');
  } catch (error) {
    // The SDK, decoder or renderer can include untrusted data in an exception.
    if (error instanceof Error && failures.has(error.message)) throw Error(error.message);
    throw Error('HOST_CODE_UNAVAILABLE');
  }
}
