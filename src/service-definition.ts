import { createHash } from 'node:crypto';
import { installerPath } from './service-path.js';

export function xml(s: string) {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function systemd(value: string, expandCommand = true) {
  if (/[\r\n\0]/.test(value)) throw Error('INVALID_SERVICE_PATH');
  const escaped = value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%');
  // Environment= expands specifiers but, unlike ExecStart=, treats $ literally.
  return '"' + (expandCommand ? escaped.replaceAll('$', () => '$$') : escaped) + '"';
}

function checksum(content: string) {
  return createHash('sha256').update(content).digest('hex');
}

export function posixDefinition(
  platform: 'darwin' | 'linux', marker: string, args: string[], env: NodeJS.ProcessEnv,
) {
  const path = installerPath(env);
  if (platform === 'darwin') {
    const body = '<?xml version="1.0" encoding="UTF-8"?>' +
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' +
      '<plist version="1.0"><dict><key>Label</key><string>com.moremote.cli</string>' +
      '<key>Description</key><string>' + marker + '</string>' +
      '<key>ProgramArguments</key><array>' + args.map(arg => '<string>' + xml(arg) + '</string>').join('') + '</array>' +
      '<key>EnvironmentVariables</key><dict><key>MOREMOTE_INSTALL_PATH</key><string>' + xml(path) + '</string></dict>' +
      '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>AbandonProcessGroup</key><true/>' +
      '<key>ProcessType</key><string>Background</string></dict></plist>\n';
    return body + '<!-- moremote-sha256=' + checksum(body) + ' -->\n';
  }
  const body = '[Unit]\nDescription=' + marker + '\n[Service]\nExecStart=' + args.map(arg => systemd(arg)).join(' ') +
    '\nEnvironment=' + systemd('MOREMOTE_INSTALL_PATH=' + path, false) +
    '\nKillMode=process\nRestart=on-failure\nRestartSec=5\n[Install]\nWantedBy=default.target\n';
  return body + '# moremote-sha256=' + checksum(body) + '\n';
}

// This checksum detects edits, never ownership. The caller checks the owner,
// file identity and native registration separately, including on old installs.
export function stockPosixDefinition(platform: string, expected: string, actual: string) {
  const mac = platform === 'darwin';
  const footer = mac ? /<!-- moremote-sha256=([a-f0-9]{64}) -->\n$/ : /# moremote-sha256=([a-f0-9]{64})\n$/;
  const digest = footer.exec(actual);
  if (digest && checksum(actual.slice(0, digest.index)) !== digest[1]) return false;

  // A valid checksum from another release is not proof that all keys are
  // understood. Compare the template, allowing only the installer snapshot
  // and the two executable slots to change across retained versions.
  const environment = mac
    ? /<key>EnvironmentVariables<\/key><dict><key>MOREMOTE_INSTALL_PATH<\/key><string>[^<]*<\/string><\/dict>/
    : /^Environment="MOREMOTE_INSTALL_PATH=(?:[^"\\\r\n]|\\[^\r\n])*"\n/m;
  const argumentsPattern = mac
    ? /<array><string>([^<]*)<\/string><string>([^<]*)<\/string>/
    : /^ExecStart="((?:[^"\\\r\n]|\\[^\r\n])*)" "((?:[^"\\\r\n]|\\[^\r\n])*)" /m;
  const template = expected.replace(footer, '').replace(environment, digest ? 'ENV' : '');
  const original = actual.replace(footer, '');
  const body = digest ? original.replace(environment, 'ENV') : original;
  const current = argumentsPattern.exec(template);
  const prior = argumentsPattern.exec(body);
  if (!current || !prior) return false;
  if (prior[1] !== current[1] && !/^\/.*\/node$/.test(prior[1])) return false;
  if (prior[2] !== current[2] && !/^\/.*\/bin\/moremote-(cli|service)\.js$/.test(prior[2])) return false;
  const normalized = body.replace(argumentsPattern, () => current[0]);
  if (normalized === template) return true;

  // Releases before process isolation omitted one managed setting.
  const isolation = mac ? '<key>AbandonProcessGroup</key><true/>' : 'KillMode=process\n';
  return !digest && normalized === template.replace(isolation, '');
}
