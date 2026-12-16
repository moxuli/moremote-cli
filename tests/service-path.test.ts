import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnPaseoStart } from '../src/paseo-startup.ts';

const posix = { skip: process.platform === 'win32', timeout: 8000 };
const system = '/usr/bin:/bin:/usr/sbin:/sbin';

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'service-search-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const shell = join(home, 'login shell'), log = join(home, 'result');
  const user = join(home, 'user $tools'), fallback = join(home, '.local', 'bin');
  const execPath = join(home, 'runtime', 'node');
  const env = { HOME: home, SHELL: shell, PATH: system, XPC_SERVICE_NAME: 'com.moremote.cli' };
  async function launcher(dir: string) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'paseo'), `#!${process.execPath}
const {PATH, PASEO_HOME, LOGIN_SECRET, MOREMOTE_INSTALL_PATH}=process.env;
require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  dir:require('node:path').dirname(__filename), PATH, PASEO_HOME, LOGIN_SECRET, MOREMOTE_INSTALL_PATH
}));`, { mode: 0o700 });
  }
  await launcher(fallback); // Never let a failing test reach an installed Paseo.
  async function login(script: string) {
    await writeFile(shell, '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
  }
  async function result() { return JSON.parse(await readFile(log, 'utf8')); }
  return { home, env, execPath, user, fallback, launcher, login, result };
}

test('a retained LaunchAgent discovers Paseo and its tools from the same login PATH', posix, async t => {
  const f = await fixture(t);
  await f.launcher(f.user);
  await f.login(String.raw`echo startup-noise
[ "$1" = -l ] || exit 8
shift
export LOGIN_SECRET=private
export PATH="$HOME/user \$tools:$PATH"
exec /bin/sh "$@"`);
  assert.deepEqual(await spawnPaseoStart(f.home, undefined, { ...f, platform: 'darwin' }), { ok: true, code: null });
  const result = await f.result();
  assert.equal(result.dir, f.user);
  assert.equal(result.PASEO_HOME, f.home);
  assert.equal(result.LOGIN_SECRET, undefined);
  assert.ok(result.PATH.split(':').includes(f.user));
  assert.ok(result.PATH.split(':').includes(f.fallback));
  assert.doesNotMatch(result.PATH, /startup-noise/);
});

test('systemd scope gets the merged PATH without changing which systemd-run isolates it', posix, async t => {
  const f = await fixture(t);
  await f.launcher(f.user);
  const manager = join(f.home, 'manager');
  await mkdir(manager);
  await writeFile(join(manager, 'systemd-run'), '#!/bin/sh\nif [ "$1" = --help ]; then echo --expand-environment; exit; fi\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', {mode:0o700});
  await writeFile(join(f.user, 'systemd-run'), '#!/bin/sh\nexit 9\n', {mode:0o700});
  await f.login('exit 1');
  // Put the fake manager first: a real /usr/bin/systemd-run on Linux runners must not win.
  const env = { ...f.env, PATH: `${manager}:${system}`, XPC_SERVICE_NAME: '', INVOCATION_ID: 'unit', MOREMOTE_INSTALL_PATH: f.user };
  const res = await spawnPaseoStart(f.home, undefined, { ...f, env, platform: 'linux', systemDirs: [manager] });
  assert.equal(res.ok, true);
  const result = await f.result();
  assert.equal(result.dir, f.user);
  assert.ok(result.PATH.split(':').includes(f.user));
  assert.equal(result.MOREMOTE_INSTALL_PATH, undefined);
});

for (const failure of ['hang', 'error', 'oversize', 'missing']) {
  test('login shell '+failure+' falls back to absolute installer and user bins', posix, async t => {
    const f = await fixture(t);
    if (failure !== 'missing') await f.login({
      hang: 'trap "" TERM; /bin/sleep 20',
      error: 'echo /discard >&3; exit 2',
      oversize: 'printf "/%070000d\\n" 1 >&3',
    }[failure]!);
    const env = { ...f.env, MOREMOTE_INSTALL_PATH: '/extra:/bin::relative:.:/extra' };
    const started = Date.now();
    const result = await spawnPaseoStart(f.home, undefined, { ...f, env, platform:'darwin', pathTimeoutMs: 200 });
    assert.equal(result.ok, true);
    assert.ok(Date.now() - started < 3500);
    const dirs = (await f.result()).PATH.split(':');
    assert.equal(dirs.filter((d:string) => d === '/extra').length, 1);
    assert.equal(dirs[0], join(f.home, 'runtime'));
    assert.ok(dirs.includes(join(f.home, '.cargo', 'bin')));
    assert.ok(dirs.includes('/opt/homebrew/bin'));
    assert.ok(!dirs.some((dir:string) => !dir.startsWith('/') || dir === '/discard' || dir.length > 4096));
  });
}

test('the existing explicit Paseo wins when another appears on login', posix, async t => {
  const f = await fixture(t);
  await f.launcher(f.user);
  await f.login('printf "/new/bin\\n" >&3');
  const env = { ...f.env, PATH: f.user + ':' + system };
  await spawnPaseoStart(f.home, undefined, { ...f, env, platform: 'darwin' });
  assert.equal((await f.result()).dir, f.user);
  assert.ok((await f.result()).PATH.split(':').includes('/new/bin'));
});

test('cancelling during login never reaches the launcher', posix, async t => {
  const f = await fixture(t);
  await f.login('/bin/sleep 20');
  const result = await spawnPaseoStart(f.home, AbortSignal.timeout(150), { ...f, platform: 'darwin' });
  assert.deepEqual(result, { ok: false, code: 'PASEO_START_ABORTED' });
  await assert.rejects(f.result(), { code: 'ENOENT' });
});

test('Windows resolves the single inherited Path without a command shell or case duplicates', async () => {
  const { createPathResolver } = await import('../src/service-path.ts');
  const env = { Path: '"C:\\Tools";c:\\TOOLS;.;C:\\User Bin;C:relative', SHELL: 'never', APPDATA: 'C:\\Roaming' };
  const path = await createPathResolver()(env, 'win32', 'C:\\User');
  assert.deepEqual(path.split(';').slice(0, 2), ['C:\\Tools', 'C:\\User Bin']);
  assert.ok(path.split(';').includes('C:\\Roaming\\npm'));
  assert.ok(!path.includes('relative'));
});

test('cache is bounded to one startup, does not run in foreground and refreshes on a later startup', posix, async t => {
  const { createPathResolver } = await import('../src/service-path.ts');
  const f = await fixture(t);
  await f.login('echo 1 >> "$HOME/visits"; printf "/first\\n" >&3');
  const lookup = createPathResolver();
  await lookup({ ...f.env, XPC_SERVICE_NAME: '' }, 'darwin', f.home);
  await assert.rejects(readFile(join(f.home, 'visits')), {code:'ENOENT'});
  assert.ok((await lookup(f.env, 'darwin', f.home)).includes('/first'));
  await f.login('echo 2 >> "$HOME/visits"; printf "/second\\n" >&3');
  assert.ok((await lookup(f.env, 'darwin', f.home)).includes('/first'));
  assert.ok((await createPathResolver()(f.env, 'darwin', f.home)).includes('/second'));
  assert.equal(await readFile(join(f.home, 'visits'), 'utf8'), '1\n2\n');
});

test('a retained npm prefix supplies both Paseo and sibling commands, keeping existing Node order', posix, async t => {
  const f = await fixture(t);
  const prefix = join(f.home, 'custom', 'bin');
  await f.launcher(prefix);
  await writeFile(join(f.home, '.npmrc'), 'prefix=~/custom\n');
  await f.login('exit 1');
  const env = { ...f.env, PATH: '/first:' + join(f.home, 'runtime') + ':' + system };
  const res = await spawnPaseoStart(f.home, undefined, { ...f, env, platform: 'darwin' });
  assert.equal(res.ok, true);
  const result = await f.result();
  assert.equal(result.dir, prefix);
  assert.ok(result.PATH.split(':').includes(prefix));
  assert.ok(result.PATH.startsWith('/first:'));
});

test('a supervisor appearing during systemd capability discovery wins the handoff', posix, async t => {
  const f = await fixture(t);
  await f.login('exit 1');
  const manager = join(f.home, 'service');
  await mkdir(manager);
  await writeFile(join(manager, 'systemd-run'), `#!/bin/sh
if [ "$1" = --help ]; then : > "${f.home}/published"; echo --expand-environment; exit; fi
exit 2
`, {mode:0o700});
  const env = { ...f.env, PATH: `${manager}:${system}`, INVOCATION_ID: 'unit' };
  const { existsSync } = await import('node:fs');
  const res = await spawnPaseoStart(f.home, undefined, { ...f, env, platform: 'linux', systemDirs: [manager],
    isAlive: () => existsSync(join(f.home, 'published')) });
  assert.equal(res.code, 'PASEO_ALREADY_RUNNING');
  await assert.rejects(f.result(), { code: 'ENOENT' });
});

test('an official Node sibling retains priority over another Paseo installed later', posix, async t => {
  const f = await fixture(t);
  await f.launcher(f.user);
  await f.login('printf "%s\\n" "$HOME/user \\$tools" >&3');
  const bin = join(f.home, 'lib/node_modules/@getpaseo/cli/bin');
  await mkdir(bin, {recursive:true});
  await writeFile(join(bin, 'paseo'), `
    require('node:fs').writeFileSync(${JSON.stringify(join(f.home,'result'))}, JSON.stringify({pinned:true}));
  `);
  await mkdir(join(f.home,'runtime'));
  await symlink(process.execPath, f.execPath);
  const res = await spawnPaseoStart(f.home, undefined, { ...f, platform: 'darwin' });
  assert.equal(res.ok,true);
  assert.deepEqual(await f.result(), {pinned:true});
});
