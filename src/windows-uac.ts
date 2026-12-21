import {win32} from 'node:path';
import {fileURLToPath} from 'node:url';
import {command} from './service.js';
import type {Mode} from './windows-permission.js';

function shell(script:string, timeout=15000) {
 if(process.platform!=='win32'||!process.env.SystemRoot)throw Error('WINDOWS_REQUIRED');
 const executable=win32.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
 return command(executable,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],true,timeout);
}

// Query only the elevation bit of the live same-user process. An access
// failure, foreign principal or different session is not evidence of elevation.
export async function inspectProcess(pid:number) {
 if(!Number.isSafeInteger(pid)||pid<2||pid>0x7fffffff)throw Error('INVALID_PASEO_PID');
 const script=`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class MoRemoteElevation {
 [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int id);
 [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
 [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int type, out int value, int size, out int needed);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 public static bool Elevated(int id) {
   IntPtr process = OpenProcess(0x1000, false, id);
   if (process == IntPtr.Zero) throw new InvalidOperationException();
   try {
     IntPtr token;
     if (!OpenProcessToken(process, 8, out token)) throw new InvalidOperationException();
     try {
       using (WindowsIdentity user = new WindowsIdentity(token))
       using (WindowsIdentity current = WindowsIdentity.GetCurrent()) {
         if (!current.User.Equals(user.User)) throw new InvalidOperationException();
       }
       int elevated, needed;
       if (!GetTokenInformation(token, 20, out elevated, 4, out needed)) throw new InvalidOperationException();
       return elevated != 0;
     } finally { CloseHandle(token); }
   } finally { CloseHandle(process); }
 }
}
'@
$worker=Get-Process -Id ${pid}
if ($worker.SessionId -ne (Get-Process -Id $PID).SessionId -or $worker.SessionId -eq 0) { throw 'SESSION_MISMATCH' }
[Console]::WriteLine(([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))
[Console]::WriteLine([MoRemoteElevation]::Elevated($worker.Id))
[Console]::WriteLine([MoRemoteElevation]::Elevated($PID))
`;
 const [sid,worker,caller]=(await shell(script)).trim().split(/\r?\n/);
 if(!/^S-1-[0-9-]+$/.test(sid)||![worker,caller].every(v=>v==='True'||v==='False'))throw Error('UNKNOWN_ELEVATION');
 return {sid,worker:worker==='True'?'elevated':'normal',caller:caller==='True'?'elevated':'limited'} as const;
}

export interface Approval {mode:Mode;dir:string;sid:string;fingerprint:string;attempt:string}
const quote=(value:string)=>"'"+value.replaceAll("'","''")+"'";

// The broker receives a fixed helper and one opaque argv value. Never relay a
// shell command, a password, a task definition or an arbitrary executable.
export async function requestUac(input:Approval) {
 const helper=fileURLToPath(new URL('../bin/moremote-notification-permission.js',import.meta.url));
 const payload=Buffer.from(JSON.stringify(input)).toString('base64url');
 const args='"'+helper+'" '+payload;
 const script=`
$ErrorActionPreference='Stop'
try {
  $approval=Start-Process -FilePath ${quote(process.execPath)} -ArgumentList ${quote(args)} -Verb RunAs -PassThru
  ${input.mode==='upgrade'?"[Console]::WriteLine('started'); return":''}
  $approval.WaitForExit()
  if ($approval.ExitCode -eq 0) { [Console]::WriteLine('approved') } else { [Console]::WriteLine('failed') }
} catch {
  for ($cause=$_.Exception; $null -ne $cause; $cause=$cause.InnerException) {
    if ($cause.NativeErrorCode -eq 1223 -or $cause.HResult -eq -2147023673) {
      [Console]::WriteLine('declined')
      return
    }
  }
  [Console]::WriteLine('failed')
}
`;
 const result=(await shell(script,300000)).trim();
 return result==='approved'||result==='declined'||result==='started'?result:'failed';
}

// Elevation is for the companion only. A failed check cannot authorize launch.
export async function isWindowsAdministrator(){
 const answer=(await shell(`
$principal=New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
[Console]::WriteLine($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))
`)).trim();
 return answer!=='False';
}
