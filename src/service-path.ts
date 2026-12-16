import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';
import { posix, win32 } from 'node:path';
import type { Readable } from 'node:stream';

const PATH_LIMIT = 32 * 1024;

export function inheritedPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  if (platform !== 'win32') return env.PATH;
  const key = Object.keys(env).sort().find(name => name.toUpperCase() === 'PATH');
  return key && env[key];
}

export function mergePath(platform: NodeJS.Platform, ...sources: (string | undefined)[]) {
  const windows = platform === 'win32';
  const separator = windows ? ';' : ':';
  const dirs = new Map<string, string>();
  for (const source of sources) {
    for (let part of source?.split(separator) ?? []) {
      if (windows) part = part.replace(/^"(.*)"$/, '$1');
      if (!part || /[\x00-\x1f\x7f\ufffd\ufffe\uffff]/.test(part)) continue;
      if (windows ? !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(part) : !posix.isAbsolute(part)) continue;
      const key = windows ? win32.normalize(part).toLowerCase() : part;
      if (!dirs.has(key)) dirs.set(key, part);
    }
  }
  return [...dirs.values()].join(separator);
}

// Keep a private fallback for the launcher. Do not change the service manager's
// own PATH or persist temporary project commands inserted by npm run / npx.
export function installerPath(env: NodeJS.ProcessEnv) {
  const path = mergePath('linux', env.PATH).split(':')
    .filter(dir => !/\/node_modules\/\.bin\/?$/.test(dir)).join(':');
  return Buffer.byteLength(path) <= PATH_LIMIT ? path : '';
}

function accountShell() {
  try { return userInfo().shell; } catch { return null; }
}

// Only fd 3 carries a result. Profiles can print banners, change variables or
// spawn children holding a pipe open. Bound both the bytes and the whole wait.
async function loginPath(shell: string, home: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, timeoutMs = 2500) {
  if (signal?.aborted || !posix.isAbsolute(shell)) return '';
  const child = spawn(shell, ['-l', '-c', '/usr/bin/printenv PATH >&3'], {
    cwd: home, detached: true, windowsHide: true, shell: false,
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    env: { HOME: home, SHELL: shell, USER: env.USER, LOGNAME: env.LOGNAME, LANG: env.LANG,
      ZDOTDIR: env.ZDOTDIR, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
      PATH: mergePath('linux', env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin') },
  });
  return new Promise<string>(resolve => {
    const stream = child.stdio[3] as Readable;
    const chunks: Buffer[] = [];
    let size = 0, done = false;
    function finish(value: string) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      stream.destroy();
      resolve(value);
    }
    function cancel() {
      if (done) return;
      if (child.pid) {
        // Only this probe owns the detached process group.
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      finish('');
    }
    const timer = setTimeout(cancel, timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    child.once('error', () => finish(''));
    stream.on('error', cancel);
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > PATH_LIMIT) cancel();
      else chunks.push(chunk);
    });
    child.once('close', code => {
      const value = Buffer.concat(chunks).toString('utf8').replace(/\n$/, '');
      finish(code === 0 && !/[\r\n]/.test(value) ? value : '');
    });
  });
}

export function createPathResolver() {
  let cached: { shell: string; home: string; path: string; expires: number } | undefined;
  return async (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string, signal?: AbortSignal, timeoutMs?: number) => {
    const inherited = inheritedPath(env, platform);
    if (platform === 'win32') {
      return mergePath(platform, inherited, win32.join(env.APPDATA || win32.join(home, 'AppData', 'Roaming'), 'npm'),
        win32.join(home, '.local', 'bin'), win32.join(home, '.cargo', 'bin'));
    }
    // Existing registrations keep running across managed updates without a
    // rewrite. Recognize their native markers as well as the new snapshot.
    const service = env.MOREMOTE_INSTALL_PATH !== undefined ||
      (platform === 'darwin' ? env.XPC_SERVICE_NAME === 'com.moremote.cli' : !!env.INVOCATION_ID);
    if (!service) return mergePath(platform, inherited);
    const shell = env.SHELL || accountShell();
    let login = '';
    if (shell) {
      if (cached && cached.shell === shell && cached.home === home && cached.expires > Date.now()) {
        login = cached.path;
      } else {
        login = await loginPath(shell, home, env, signal, timeoutMs).catch(() => '');
        if (!signal?.aborted) cached = { shell, home, path: login, expires: Date.now() + (login ? 120_000 : 30_000) };
      }
    }
    return mergePath(platform, inherited, login, env.MOREMOTE_INSTALL_PATH,
      posix.join(home, '.local/bin'), posix.join(home, '.npm-global/bin'), posix.join(home, '.cargo/bin'),
      posix.join(home, '.volta/bin'), posix.join(home, '.bun/bin'), '/opt/homebrew/bin', '/usr/local/bin',
      '/usr/bin:/bin:/usr/sbin:/sbin');
  };
}
