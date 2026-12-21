#!/usr/bin/env node
// Windows UAC entry. Only the owning user can complete a pending request.
async function main() {
  if (process.platform !== 'win32' || process.argv.length !== 3) throw Error();
  const { completeApproval } = await import('../dist/windows-notifications.js');
  await completeApproval(JSON.parse(Buffer.from(process.argv[2], 'base64url').toString('utf8')));
}
main().catch(() => {
  console.error('WINDOWS_NOTIFICATION_PERMISSION_FAILED');
  process.exitCode = 1;
});
