// Vetted Windows process and registration checks for offline code cutover.
// Only booleans and PIDs leave the process probe; no config or service
// registration body is returned or included in an error.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { hasExactLocalRegistration } from './opencrew-install-v2.mjs';
import { PRODUCTION_HOST, readPlainQualificationBytes } from './opencrew-production-proof.mjs';

const key = value => resolve(value).toLowerCase();
const shaFile = file => createHash('sha256').update(readFileSync(file)).digest('hex');

export function assertDefaultProductionWindowsProfile(home, { env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32' || typeof home !== 'string' || !isAbsolute(home) ||
      !env.USERPROFILE || key(env.USERPROFILE) !== key(home)) {
    throw new Error('This command requires the standard local Windows OpenCode profile.');
  }
  const config = join(home, '.config'), data = join(home, '.local', 'share'), state = join(home, '.local', 'state');
  const paths = { HOME: home, LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_STATE_HOME: state,
    OPENCODE_CONFIG_DIR: join(config, 'opencode'), OPENCODE_DB: join(data, 'opencode', 'opencode.db') };
  const local = typeof env.LOCALAPPDATA === 'string' && isAbsolute(env.LOCALAPPDATA);
  if (!local || env.OPENCREW_DATA_DIR !== undefined || env.SESSION_LINK_DATA_DIR !== undefined || env.OPENCODE_CONFIG !== undefined || env.OPENCODE_CONFIG_CONTENT !== undefined) {
    throw new Error('A nonstandard OpenCode profile or data override is configured; no install is permitted.');
  }
  for (const [name, expected] of Object.entries(paths)) {
    if (env[name] !== undefined && (typeof env[name] !== 'string' || !isAbsolute(env[name]) || key(env[name]) !== key(expected))) {
      throw new Error(`A noncanonical OpenCode path is configured (${name}); no install is permitted.`);
    }
  }
}

export function assertProductionRegistration(home) {
  const config = join(home, '.config', 'opencode');
  try {
    const files = ['opencode.jsonc', 'opencode.json'].map(name => join(config, name)).filter(file => lstatSync(file, { throwIfNoEntry: false }));
    if (files.length !== 1 || !hasExactLocalRegistration(readPlainQualificationBytes(files[0], 4 * 1024 * 1024).toString('utf8'),
      join(config, 'plugins', 'opencrew'))) throw new Error('registration differs');
  } catch { throw new Error('Cannot confirm the existing local OpenCrew registration. No config was changed.'); }
}

export function assertQualifiedProductionBinary(expected = PRODUCTION_HOST) {
  try {
    if (expected !== PRODUCTION_HOST) throw new Error('host differs');
    const file = join(process.env.LOCALAPPDATA, 'Programs', 'ai.opencode.desktop', 'resources', 'opencode-cli.exe');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || key(realpathSync(file)) !== key(file) || shaFile(file) !== expected) {
      throw new Error('host differs');
    }
  } catch { throw new Error('The bundled OpenCode service differs from the qualified Windows executable. No installer change is permitted.'); }
}

// Process names include the Desktop UI, installed service and typical Node,
// Bun or command shims. Enumerate all processes before attempting cutover.
const PROCESS_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
$folder = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
if (-not $folder) { throw 'Windows profile unavailable' }
$rows = @(Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,CommandLine -ErrorAction Stop)
if ($rows.Count -eq 0) { throw 'Windows process view unavailable' }
$pids = @($rows | Where-Object {
  $_.Name -match '^opencode(?:-[a-z0-9._-]+)?\.exe$' -or (
    $_.Name -match '^(?:node|bun|deno|cmd)\.exe$' -and $_.CommandLine -match '(?:^|[\/\s"=:])opencode(?:-cli|\.m?js|\.cmd|\.ps1|\.exe)?(?:$|[\/\s"])'
  )
} | ForEach-Object { [int]$_.ProcessId })
[pscustomobject]@{ homeMatches = [bool]($folder.TrimEnd('\') -ieq $env:USERPROFILE.TrimEnd('\')); pids = $pids } | ConvertTo-Json -Compress
`;

function registeredWriter(home) {
  const file = join(home, '.local', 'state', 'opencode', 'service.json');
  let pid;
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return false;
    // The registration may contain a password. Keep it inside this function.
    pid = JSON.parse(readPlainQualificationBytes(file).toString('utf8')).pid;
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('bad pid');
  } catch { throw new Error('Cannot verify the registered OpenCode service. Stop and reconcile it before continuing.'); }
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error?.code === 'ESRCH') return false;
    throw new Error('Cannot prove the registered OpenCode service has exited.');
  }
}

export function assertProductionWindowsOffline(home) {
  assertDefaultProductionWindowsProfile(home);
  let observed;
  try {
    const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    observed = JSON.parse(execFileSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PROCESS_PROBE, 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch { throw new Error('Cannot verify the Windows profile and OpenCode processes. No install is permitted.'); }
  if (observed?.homeMatches !== true || !Array.isArray(observed.pids) || !observed.pids.every(pid => Number.isSafeInteger(pid) && pid > 0)) {
    throw new Error('Windows did not confirm the supported profile and process view.');
  }
  if (observed.pids.length || registeredWriter(home)) {
    throw new Error('OpenCode is still running. Close Desktop, TUI and the service before an offline code switch.');
  }
}
