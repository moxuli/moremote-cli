import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { Agent } from 'node:http';
import { CLIENT_CAPS } from '@getpaseo/protocol/client-capabilities';
import { WSHelloRejectedMessageSchema, type WSHelloMessage } from '@getpaseo/protocol/messages';
import { WebSocket } from 'ws';

export async function resolveBonjourName(host: string): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const answers = await Promise.race([
      lookup(host, { all: true, family: 4 }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(), 3000); }),
    ]);
    if (!answers.length) throw Error('PRIVATE_LAN_NAME_REQUIRED');
    return answers.map(answer => answer.address);
  } catch {
    throw Error('PRIVATE_LAN_NAME_REQUIRED');
  } finally {
    clearTimeout(timer);
  }
}

// Only probe a local numeric listener advertised by the authenticated daemon.
// The Host header is the exact authority iOS will present. The probe never
// carries a password, local credential, offer, or the SDK's persisted identity.
export function probeBonjourListener(ip: string, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const agent = new Agent();
    const socket = new WebSocket(`ws://${ip}:${port}/ws`, {
      headers: { Host: `${host}:${port}` },
      agent, localAddress: ip, followRedirects: false,
      perMessageDeflate: false, maxPayload: 4096, autoPong: false,
    });
    const timeout = setTimeout(() => finish('PRIVATE_LAN_PROBE_FAILED'), 2500);
    let settled = false;
    function finish(error?: string) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.terminate();
      agent.destroy();
      if (error) reject(Error(error));
      else resolve();
    }
    socket.once('unexpected-response', (_, response) => {
      finish(response.statusCode === 403 ? 'PRIVATE_LAN_HOSTNAME_DENIED' : 'PRIVATE_LAN_PROBE_FAILED');
      response.destroy();
    });
    socket.on('error', () => finish('PRIVATE_LAN_PROBE_FAILED'));
    socket.once('close', () => finish('PRIVATE_LAN_PROBE_FAILED'));
    socket.once('open', () => {
      const hello: WSHelloMessage = {
        type: 'hello', protocolVersion: 1, clientType: 'cli', clientId: 'moremote-probe-' + randomUUID(),
        capabilities: { [CLIENT_CAPS.helloRejection]: true },
      };
      socket.send(JSON.stringify(hello));
    });
    socket.once('message', (data, binary) => {
      if (!binary) {
        try {
          const response = WSHelloRejectedMessageSchema.parse(JSON.parse(data.toString()));
          if (response.reason === 'password_required' && response.accepts?.includes('password')) return finish();
        } catch { /* All unexpected or malformed replies fail closed. */ }
      }
      finish('PRIVATE_LAN_PROBE_FAILED');
    });
  });
}
