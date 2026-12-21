import { accessHint, ownerAccessCode, paseoAuthError } from './paseo-connection.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import { openLocalClient } from './host-code.js';
import { discoverHostRoutes } from './host-routes.js';

function bool(value: unknown) {
  return typeof value === 'boolean' ? value : null;
}

// No pairing offers, raw errors, paths or unfiltered daemon fields in diagnostic output.
export async function diagnoseHost(config: Config, version: string, lan: boolean) {
  const unknown = {
    version, hostCode: true, daemonRunning: null, daemonVersion: null,
    passwordConfigured: null, relayEnabled: null, relayConnected: null,
  };
  if (!existsSync(join(config.paseoHome, 'paseo.pid'))) {
    return { ...unknown, daemonRunning: false, issue: 'NO_LOCAL_DAEMON' };
  }
  let client: ReturnType<typeof openLocalClient> | undefined;
  try {
    client = openLocalClient(config);
    await client.connect();
    const id = client.sdk.getLastServerInfoMessage()?.serverId;
    if (!id || (config.daemonServerId && config.daemonServerId !== id)) {
      return { ...unknown, issue: 'DAEMON_IDENTITY_CHANGED' };
    }
    const status = await client.sdk.getDaemonStatus({ timeout: 10000 });
    if (status.serverId !== id) return { ...unknown, issue: 'DAEMON_IDENTITY_CHANGED' };
    const report = {
      ...unknown, daemonRunning: true,
      daemonVersion: typeof status.version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(status.version)
        ? status.version : null,
      passwordConfigured: bool(status.passwordConfigured),
      relayEnabled: bool(status.relay?.enabled),
      relayConnected: status.relay?.enabled === false ? false : bool(status.relayConnected),
    };
    if (!lan) return report;
    if (report.passwordConfigured !== true) return { ...report, lanReady: null };
    try {
      await discoverHostRoutes(status, { lan: true });
      return { ...report, lanReady: true };
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      const issue = /^PRIVATE_LAN_(HOSTNAME_DENIED|NAME_MISMATCH|PROBE_FAILED|NAME_REQUIRED|LISTENER_REQUIRED)$/.test(code)
        ? code : 'LAN_CHECK_FAILED';
      return { ...report, lanReady: false, issue };
    }
  } catch (error) {
    const issue = paseoAuthError(error) === ownerAccessCode ? ownerAccessCode : 'LOCAL_STATUS_UNAVAILABLE';
    return { ...unknown, issue, ...accessHint(issue) };
  } finally {
    await client?.sdk.close().catch(() => {});
  }
}
