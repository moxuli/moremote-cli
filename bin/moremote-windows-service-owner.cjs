'use strict';

const { spawn } = require('node:child_process');

const child = spawn(process.execPath, process.argv.slice(2), {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
});
child.stdout.pipe(process.stdout, { end: false });
child.stderr.pipe(process.stderr, { end: false });

// Task Scheduler may terminate just the native launcher. The launcher's input
// pipe then closes, and dropping IPC asks the retained supervisor to drain.
function releaseChild() {
    if (child.connected) child.disconnect();
}

process.stdin.once('end', releaseChild);
process.stdin.once('error', releaseChild);
process.stdin.resume();

function finish(code) {
    process.stdin.destroy();
    process.exitCode = code ?? 1;
}

child.once('error', () => finish(1));
child.once('exit', finish);
