#!/usr/bin/env node
// Offline operator entrypoint. The engine never terminates the UI or sidecar.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readActivationProof } from './opencrew-activation-proof.mjs';

const USAGE = [
  'Usage:',
  '  node scripts/opencrew-install-v2.mjs preflight --package <absolute directory> --proof <absolute receipt.json>',
  '  node scripts/opencrew-install-v2.mjs apply|recover --package <absolute directory> --proof <absolute receipt.json> --approve <plan SHA-256>',
  'Close OpenCode Desktop, TUI and its managed service first. This command never restarts them.',
].join('\n');

const FLAG = Object.freeze({ '--package': 'packageDirectory', '--proof': 'proofPath', '--approve': 'approval' });
const key = value => path.resolve(value).toLowerCase();

export function parseActivationArgs(argv) {
  if (argv.length === 1 && argv[0] === '--help') return { action: 'help' };
  const [action, ...args] = argv;
  if (!['preflight', 'apply', 'recover'].includes(action) || args.length % 2) throw new Error(USAGE);
  const parsed = { action };
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i], value = args[i + 1];
    if (!Object.hasOwn(FLAG, name) || Object.hasOwn(parsed, FLAG[name]) || !value || value.startsWith('--')) throw new Error(USAGE);
    parsed[FLAG[name]] = value;
  }
  if (!parsed.packageDirectory || !parsed.proofPath || !path.isAbsolute(parsed.packageDirectory) || !path.isAbsolute(parsed.proofPath)) throw new Error(USAGE);
  if (action === 'preflight' ? parsed.approval !== undefined : !/^[a-f0-9]{64}$/.test(parsed.approval ?? '')) throw new Error(USAGE);
  return Object.freeze(parsed);
}

// Parse only in-process: this file can contain API keys. This projection
// returns a bool and never returns configuration, credentials, or errors
// quoting source text. Deliberately refuse ambiguous duplicate registrations.
export function hasExactLocalRegistration(text, expectedDirectory) {
  try {
    const clean = text.replace(/^\uFEFF/, '').replace(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, token => token.startsWith('"') ? token : ' ')
      .replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, token => token === ',' ? '' : token);
    const config = JSON.parse(clean);
    const fields = [config.plugin, config.plugins].filter(value => value !== undefined);
    if (fields.length !== 1 || !Array.isArray(fields[0])) return false;
    let match = 0;
    for (const entry of fields[0]) {
      const specifier = Array.isArray(entry) ? entry[0] : entry;
      if (typeof specifier !== 'string') return false;
      if (/^file:/i.test(specifier)) {
        const target = fileURLToPath(specifier);
        if (key(target) === key(expectedDirectory)) match++;
        else if (/(?:^|[/\\])(?:opencrew|opencode-session-link)(?:[/\\]|$)/i.test(target)) return false;
      } else if (/(?:^|[/@:])(?:opencrew|opencode-session-link)(?:[@/]|$)/i.test(specifier)) return false;
    }
    return match === 1;
  } catch { return false; }
}

function assertStandardRegistration(home) {
  const configDir = path.join(home, '.config', 'opencode');
  let files;
  try {
    files = ['opencode.jsonc', 'opencode.json'].map(name => path.join(configDir, name)).filter(file => lstatSync(file, { throwIfNoEntry: false }));
    if (files.length !== 1) throw new Error('ambiguous config');
    const file = files[0], stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024 || key(realpathSync(file)) !== key(file)) {
      throw new Error('unsafe config');
    }
    if (!hasExactLocalRegistration(readFileSync(file, 'utf8'), path.join(configDir, 'plugins', 'opencrew'))) {
      throw new Error('different registration');
    }
  } catch { throw new Error('Cannot confirm the existing local OpenCrew registration. No config was changed; this installer only upgrades the verified default installation.'); }
}

const PROCESS_PROBE = `
$ErrorActionPreference = 'Stop'
$homeFolder = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
if (-not $homeFolder) { throw 'Windows profile could not be resolved' }
$rows = @(Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,CommandLine -ErrorAction Stop)
if ($rows.Count -eq 0) { throw 'Windows process view unavailable' }
$found = @($rows | Where-Object {
  $_.Name -match '^opencode(?:-[a-z0-9._-]+)?\\.exe$' -or (
    $_.Name -match '^(?:node|bun|deno|cmd)\\.exe$' -and $_.CommandLine -match '(?:^|[\\/\\s"=:])opencode(?:-cli|\\.m?js|\\.cmd|\\.ps1|\\.exe)?(?:$|[\\/\\s"])'
  )
} | ForEach-Object { [int]$_.ProcessId })
[pscustomobject]@{ homeMatches = [bool]($homeFolder.TrimEnd('\\') -ieq $env:USERPROFILE.TrimEnd('\\')); pids = $found } | ConvertTo-Json -Compress
`;

function registeredWriter(home) {
  const file = path.join(home, '.local', 'state', 'opencode', 'service.json');
  let record;
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 128 * 1024 || key(realpathSync(file)) !== key(file)) {
      throw new Error('unsafe registration');
    }
    // Registration contains a password. Only the PID is ever used; never
    // return or log the raw file or a JSON parse error.
    record = JSON.parse(readFileSync(file, 'utf8')).pid;
    if (!Number.isSafeInteger(record) || record < 1) throw new Error('no pid');
  } catch {
    throw new Error('Cannot verify local OpenCode service registration; stop and reconcile it before continuing.');
  }
  try { process.kill(record, 0); return true; }
  catch (error) {
    if (error?.code === 'ESRCH') return false;
    throw new Error('Cannot prove the registered OpenCode service has exited.');
  }
}

function assertWindowsOffline(home) {
  if (process.platform !== 'win32' || !process.env.USERPROFILE || key(process.env.USERPROFILE) !== key(home)) {
    throw new Error('This installer only supports the standard local Windows OpenCode profile.');
  }
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'OPENCODE_CONFIG_DIR', 'OPENCREW_DATA_DIR', 'SESSION_LINK_DATA_DIR']) {
    if (process.env[k]) throw new Error(`A non-default OpenCode path is configured (${k}); no install is permitted.`);
  }
  let observed;
  try {
    const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encoded = Buffer.from(PROCESS_PROBE, 'utf16le').toString('base64');
    observed = JSON.parse(execFileSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch { throw new Error('Cannot verify the Windows profile and OpenCode processes; no install is permitted.'); }
  if (observed?.homeMatches !== true || !Array.isArray(observed.pids) || !observed.pids.every(pid => Number.isSafeInteger(pid) && pid > 0)) {
    throw new Error('Windows did not confirm the supported profile and process view.');
  }
  if (observed.pids.length || registeredWriter(home)) {
    throw new Error('OpenCode processes or the registered service are still running. Close them before the offline upgrade.');
  }
}

function assertQualifiedBundledBinary(expectedSha256) {
  try {
    const file = path.join(process.env.LOCALAPPDATA, 'Programs', 'ai.opencode.desktop', 'resources', 'opencode-cli.exe');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || key(realpathSync(file)) !== key(file) ||
      createHash('sha256').update(readFileSync(file)).digest('hex') !== expectedSha256) throw new Error('different binary');
  } catch { throw new Error('The bundled OpenCode service differs from the qualified Windows executable. No installer change is permitted.'); }
}

// The injection seam is for source-level contract tests. The executable
// supplies no overrides; its arguments cannot select a profile or host probe.
export async function runActivationOperator(argv, {
  loadProof = readActivationProof, resolveHome = homedir, assumeOffline = assertWindowsOffline,
  verifyRegistration = assertStandardRegistration, verifyBundledBinary = assertQualifiedBundledBinary,
  loadEngine = () => import('./opencrew-activation-engine.mjs'),
} = {}) {
  const options = parseActivationArgs(argv);
  if (options.action === 'help') return USAGE;
  const proof = loadProof(options.proofPath);
  const home = resolveHome();
  const assertOffline = () => assumeOffline(home);
  assertOffline(); // No engine call (including preflight) inside a running host.
  verifyRegistration(home);
  verifyBundledBinary(proof.hostSha256);
  const { createActivationInstaller } = await loadEngine();
  const installer = createActivationInstaller({ home, packageDirectory: options.packageDirectory,
    expectedManifestSha256: proof.manifestSha256, assertOffline });
  return options.action === 'preflight'
    ? await installer.preflight() : await installer[options.action]({ approval: options.approval });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const value = await runActivationOperator(process.argv.slice(2));
    console.log(typeof value === 'string' ? value : JSON.stringify(value));
  }
  catch (error) { console.error(`OpenCrew 0.4: ${error?.message ?? String(error)}`); process.exitCode = 1; }
}
