import { spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';

export const supportsRedfoxVault = process.platform === 'win32' && Boolean(process.env.SystemRoot && isAbsolute(process.env.SystemRoot));
export const isRedfoxKey = value => typeof value === 'string' && /^[A-Za-z0-9._-]{12,512}$/.test(value);
export const isSealedKey = value => typeof value === 'string' && value.length >= 64 && value.length <= 4096 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);

// Fixed Windows DPAPI operations. Input and output use private pipes, never process arguments or logs.
const setup = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$entropy = [Text.Encoding]::ASCII.GetBytes('MCode.WechatWorkbench.RedFox.v1')
$inputValue = [Console]::In.ReadToEnd()
`;
const commands = {
  protect: `${setup}
$bytes = [Text.Encoding]::ASCII.GetBytes($inputValue)
try {
  $sealed = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope)
  [Console]::Out.Write([Convert]::ToBase64String($sealed))
} finally { [Array]::Clear($bytes, 0, $bytes.Length) }
`,
  unprotect: `${setup}
$sealed = [Convert]::FromBase64String($inputValue)
$bytes = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $entropy, $scope)
try {
  [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
} finally { [Array]::Clear($bytes, 0, $bytes.Length) }
`,
};

function transform(command, input, signal) {
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(new Error('redfox_vault_unavailable'));
    if (!supportsRedfoxVault || signal.aborted) { unavailable(); return; }
    const program = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(program, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    });
    const chunks = [];
    let size = 0;
    child.once('error', unavailable);
    child.stdin.once('error', unavailable);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 4096) { chunk.fill(0); child.kill(); } else chunks.push(chunk);
    });
    child.once('close', code => {
      const output = code === 0 && size <= 4096 ? Buffer.concat(chunks).toString('ascii') : null;
      for (const c of chunks) c.fill(0);
      if (output !== null) resolve(output); else unavailable();
    });
    child.stdin.end(input, 'ascii');
  });
}

export async function sealRedfoxKey(key, signal) {
  if (!isRedfoxKey(key)) throw new Error('redfox_key_format');
  const result = await transform(commands.protect, key, signal);
  if (!isSealedKey(result)) throw new Error('redfox_vault_unavailable');
  return result;
}

export async function openRedfoxKey(sealed, signal) {
  if (!isSealedKey(sealed)) throw new Error('redfox_vault_unavailable');
  const result = await transform(commands.unprotect, sealed, signal);
  if (!isRedfoxKey(result)) throw new Error('redfox_vault_unavailable');
  return result;
}
