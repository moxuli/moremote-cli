import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { probeBonjourListener, resolveBonjourName } from './bonjour-probe.js';
import { inheritedPath, mergePath } from './service-path.js';

interface Endpoint { host: string; port: number }
export interface DirectRoute extends Endpoint { useTLS: boolean }
interface ListenerStatus { listen: string | null; extraListeners?: unknown; tailscale?: unknown }
interface Tailnet { status: unknown; serve: unknown }
export interface RouteOptions { lan?: boolean; tailscale?: boolean }

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

function endpoint(input: unknown): Endpoint | null {
  if (typeof input !== 'string') return null;
  const match = /^(?:(localhost|[.0-9]+|\[::\]|::):)?(\d{1,5})$/.exec(input);
  if (!match) return null;
  const port = Number(match[2]);
  return port > 0 && port <= 65535 ? { host: match[1] ?? '127.0.0.1', port } : null;
}

function isLAN(ip: string) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function isTailnet(ip: unknown): ip is string {
  if (typeof ip !== 'string' || !isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

function wildcard(host: string) {
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

function listeners(status: ListenerStatus) {
  const main = endpoint(status.listen?.split(',', 1)[0]);
  const active = main ? [main] : [];
  if (Array.isArray(status.extraListeners)) {
    for (const listener of status.extraListeners) {
      const { state, address } = record(listener);
      const bound = endpoint(address);
      if (state === 'listening' && bound) active.push(bound);
    }
  }
  return active;
}

// An HTTPS handler for another service on this machine must never receive a daemon password.
function serveRoute(self: Record<string, unknown>, serve: unknown, active: Endpoint[]): DirectRoute | null {
  const host = typeof self.DNSName === 'string' ? self.DNSName.toLowerCase().replace(/\.$/, '') : '';
  if (host.length > 253 || !/^(?:[a-z0-9][a-z0-9-]{0,62}\.)+ts\.net$/.test(host)) return null;
  const config = record(serve);
  const key = host + ':443';
  if (record(record(config.TCP)['443']).HTTPS !== true || record(config.AllowFunnel)[key]) return null;
  const handlers = record(record(record(config.Web)[key]).Handlers);
  if (Object.keys(handlers).length !== 1) return null;
  const target = record(handlers['/']).Proxy;
  const proxy = typeof target === 'string' ? /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})\/?$/.exec(target) : null;
  if (!proxy || !active.some(({ host, port }) => port === Number(proxy[2]) &&
    (wildcard(host) || host === proxy[1] || (host === '127.0.0.1' && proxy[1] === 'localhost')))) return null;
  return { host, port: 443, useTLS: true };
}

export function selectHostRoutes(
  status: ListenerStatus, localIPs: string[], options: RouteOptions, tailnet?: Tailnet, localName = hostname(),
): DirectRoute[] {
  const active = listeners(status);
  const routes: DirectRoute[] = [];
  function add(route: DirectRoute) {
    if (!routes.some(other => other.host === route.host && other.port === route.port)) routes.push(route);
  }
  const tail = record(status.tailscale);
  const bound = endpoint(tail.address);
  const snapshot = record(tailnet?.status);
  const self = record(snapshot.Self);
  const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.filter(isTailnet) : [];
  const running = snapshot.BackendState === 'Running' && self.Online !== false;
  // A cached daemon route cannot override an explicit stopped/changed node
  // or a removed interface. With no status utility, require local ownership.
  if (tail.state === 'on' && bound && bound.host === tail.ip && isTailnet(bound.host) &&
      localIPs.includes(bound.host) && (tailnet?.status === undefined || (running && ips.includes(bound.host)))) {
    add({ ...bound, useTLS: false });
  }
  if (running) {
    const served = serveRoute(self, tailnet?.serve, active);
    if (served && ips.some(ip => localIPs.includes(ip))) add(served);
    for (const host of ips) {
      const listener = active.find(item => item.host === host || wildcard(item.host));
      if (listener && localIPs.includes(host)) add({ host, port: listener.port, useTLS: false });
    }
  }
  if (!routes.length && options.tailscale) throw Error('TAILSCALE_LISTENER_OR_SERVE_REQUIRED');
  const lan: DirectRoute[] = [];
  if (options.lan) {
    const label = localName.toLowerCase().replace(/\.local\.?$/, '');
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) throw Error('PRIVATE_LAN_NAME_REQUIRED');
    for (const { host, port } of active) {
      if (localIPs.some(ip => isLAN(ip) && (host === ip || wildcard(host)))) {
        lan.push({ host: label + '.local', port, useTLS: false });
      }
    }
    if (!lan.length) throw Error('PRIVATE_LAN_LISTENER_REQUIRED');
    routes.splice(7); // Reserve at least one slot for the explicitly requested LAN.
    for (const route of lan) add(route);
  }
  return routes.slice(0, 8);
}

function installedTailscale() {
  const path = mergePath(process.platform, inheritedPath(process.env, process.platform));
  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    const file = join(directory, process.platform === 'win32' ? 'tailscale.exe' : 'tailscale');
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* Try the next absolute directory. */ }
  }
  return undefined;
}

async function readTailscale(binary: string, args: string[]): Promise<unknown> {
  try {
    const { stdout } = await promisify(execFile)(binary, args, {
      shell: false, windowsHide: true, timeout: 2500, maxBuffer: 512 * 1024,
      encoding: 'utf8', env: {
        HOME: process.env.HOME, SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE,
        LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      },
    });
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

// Bonjour can include this Mac's own loopback and self-assigned adapters.
// Neither can authorize a route or become the target of a password probe.
export function bonjourProbeAddress(
  status: ListenerStatus, owned: string[], answers: string[], port: number,
): string {
  const active = listeners(status);
  for (const ip of answers) {
    if (!owned.includes(ip) || !isIPv4(ip) ||
        !(isLAN(ip) || ip.startsWith('127.') || ip.startsWith('169.254.'))) {
      throw Error('PRIVATE_LAN_NAME_MISMATCH');
    }
  }
  const address = answers.find(ip => isLAN(ip) && active.some(listener =>
    listener.port === port && (listener.host === ip || wildcard(listener.host))));
  if (!address) throw Error('PRIVATE_LAN_NAME_MISMATCH');
  return address;
}

export async function discoverHostRoutes(status: ListenerStatus, options: RouteOptions) {
  const interfaces = Object.values(networkInterfaces());
  const localIPs = interfaces.flatMap(entries =>
    entries?.filter(entry => !entry.internal && entry.family === 'IPv4').map(entry => entry.address) ?? []);
  let localName = hostname();
  if (options.lan && process.platform === 'darwin') {
    const name = await promisify(execFile)('/usr/sbin/scutil', ['--get', 'LocalHostName'],
      { timeout: 1500, encoding: 'utf8' }).catch(() => undefined);
    if (!name?.stdout.trim()) throw Error('PRIVATE_LAN_NAME_REQUIRED');
    localName = name.stdout.trim();
  }
  const binary = installedTailscale();
  const snapshot = binary ? await readTailscale(binary, ['status', '--json', '--peers=false']) : undefined;
  const serve = binary && record(snapshot).BackendState === 'Running'
    ? await readTailscale(binary, ['serve', 'status', '--json']) : undefined;
  const routes = selectHostRoutes(status, localIPs, options, { status: snapshot, serve }, localName);
  if (options.lan) {
    const lan = routes.filter(route => route.host.endsWith('.local'));
    const answers = await resolveBonjourName(lan[0].host);
    const loopback = interfaces.flatMap(entries => entries?.filter(entry =>
      entry.internal && entry.family === 'IPv4' && entry.address.startsWith('127.')).map(entry => entry.address) ?? []);
    const owned = [...localIPs, ...loopback];
    const targets = lan.map(route => ({ ...route, ip: bonjourProbeAddress(status, owned, answers, route.port) }));
    await Promise.all(targets.map(({ ip, host, port }) => probeBonjourListener(ip, host, port)));
  }
  return routes;
}
