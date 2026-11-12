import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Keep the key off the process command line. Windows DPAPI binds the blob to this user.
function transform(operation, input) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
    "[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::" +
    operation + "($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))";
  const result = spawnSync(exe, ['-NoProfile','-NonInteractive','-Command',script],
    { input, encoding:'utf8', timeout:10000, windowsHide:true, maxBuffer:128*1024 });
  if (result.status !== 0 || !result.stdout.trim()) throw new Error('Windows 密钥保护不可用，请检查当前 Windows 用户');
  return result.stdout.trim();
}
export const protectKey = value => transform('Protect', Buffer.from(value,'utf8').toString('base64'));
export const unprotectKey = blob => Buffer.from(transform('Unprotect', blob),'base64').toString('utf8');
