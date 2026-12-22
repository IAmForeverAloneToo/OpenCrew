import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// The package version is the one in the repository's package.json.
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
// Skill folders shipped with the release build and copied by the installer.
export const SKILLS = Object.freeze(['opencrew-manager', 'opencrew-messaging']);
const CORE_MODULES = Object.freeze(`assignments checklist crew-board crew-notes crew-overview crew-panel crew-runs crew-settings delivery
  hire-policy keep-warm legacy-names loop-guard manager-controls model-routing organization peer-text release-profile requests run-mode server stage-mailbox standalone-hire
  store-utils sub-crews tool-visibility turn-end-accept worker-agent worker-failures worker-model worker-placement worker-reuse`.split(/\s+/).map(name => `${name}.js`));

export const ROLE_AGENTS = Object.freeze(['opencrew-explorer.md', 'opencrew-fixer.md', 'opencrew-reviewer.md']);

// Relative paths of every file in a skill folder, sorted, with / separators.
function skillFiles(directory, prefix = '') {
  return readdirSync(join(directory, prefix), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => entry.isDirectory() ? skillFiles(directory, `${prefix}${entry.name}/`)
      : entry.isFile() ? [`${prefix}${entry.name}`] : []);
}

// Build a relocatable plugin from source. No downloads, edits to the installed
// plugin, or dependence on previously installed dist files. Fail if the output
// already exists; installation is an independent, native qualification gate.
export function buildOpenCrew(destination, { coreOnly = false, supervisionStage = false } = {}) {
  if (typeof destination !== 'string' || !destination.trim()) throw new Error('Provide a new output directory.');
  if (typeof supervisionStage !== 'boolean' || (supervisionStage && coreOnly)) throw new Error('Supervision stage is incompatible with core-only builds.');
  const pkgVersion = version;
  const withDesktop = !coreOnly;
  const source = join(root, 'src', 'messaging');
  const entries = new Map([
    ['index.js', Buffer.from('export { default, setup, server } from "./dist/index.js";\n')],
    ['LICENSE', readFileSync(join(root, 'LICENSE'))],
    ['README.md', readFileSync(join(root, 'docs', 'plugin-readme.md'))],
    ['package.json', json({
      name: 'opencrew', version: pkgVersion, type: 'module', license: 'MIT',
      description: 'OpenCrew: persistent workers and cross-session coordination for OpenCode',
      engines: { node: '>=24.20.0' }, main: './index.js',
      exports: { '.': './index.js', ...(withDesktop ? { './gui-experimental': './gui-experimental.cjs' } : {}) },
      files: ['index.js', 'dist', 'LICENSE', 'opencrew-manifest.json', ...(withDesktop ? ['gui-experimental.cjs', 'FONTS-LICENSE.md', 'skills', 'agents'] : [])],
    })],
  ]);
  const discovered = readdirSync(source).filter(name => /^[a-z][a-z0-9-]*\.js$/.test(name)).sort();
  if (JSON.stringify(discovered) !== JSON.stringify(CORE_MODULES)) {
    throw new Error('OpenCrew core module inventory changed. Review the package allowlist before releasing.');
  }
  for (const name of CORE_MODULES) {
    entries.set(`dist/${name === 'server.js' ? 'index.js' : name}`, readFileSync(join(source, name)));
  }
  if (supervisionStage) {
    entries.set('index.js', Buffer.from(`import core from './dist/index.js';
import { attachStageSupervision } from './dist/supervision/host.js';
export const server = core.server;
export const setup = context => core.setup(context, attachStageSupervision);
export default { ...core, setup };
`));
    // The catalog is shared with the stage loop. Release permit and signed
    // authority readers are not part of this profile.
    for (const name of ['host.js', 'production-catalog.js', 'run-supervisor.js']) entries.set(`dist/supervision/${name}`, readFileSync(join(source, 'supervision', name)));
  }
  if (!entries.has('dist/index.js')) throw new Error('Missing OpenCrew server source.');
  if (withDesktop) {
    const gui = join(source, 'gui-experimental.cjs');
    const skillDirs = SKILLS.map(name => join(root, 'skills', name));
    if (!existsSync(gui) || skillDirs.some(dir => !existsSync(join(dir, 'SKILL.md')))) throw new Error('Release sources are incomplete. Use --core-only for synthetic server qualification, not installation.');
    entries.set('gui-experimental.cjs', readFileSync(gui));
    // The license of the fonts embedded in the panel travels with it.
    entries.set('FONTS-LICENSE.md', readFileSync(join(root, 'docs', 'fonts-license.md')));
    // Each whole skill folder ships: SKILL.md plus the reference files it links.
    SKILLS.forEach((skill, i) => {
      for (const name of skillFiles(skillDirs[i])) entries.set(`skills/${skill}/${name}`, readFileSync(join(skillDirs[i], name)));
    });
    // Role agents (explorer, fixer, reviewer). The installer copies them into
    // the OpenCode agents folder without overwriting a copy the user edited.
    for (const name of ROLE_AGENTS) entries.set(`agents/${name}`, readFileSync(join(root, 'agents', name)));
  }
  const manifest = { displayName: 'OpenCrew', pluginID: 'opencrew', version: pkgVersion, schemaVersion: 1, mailboxSchemaVersion: 2,
    profile: coreOnly ? 'core-qualification' : supervisionStage ? 'supervision-stage' : 'release',
    files: [...entries].map(([name, bytes]) => ({ path: name, sha256: sha256(bytes), bytes: bytes.length })) };
  const directory = resolve(destination);
  mkdirSync(directory);
  for (const [name, bytes] of entries) {
    const output = join(directory, name);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, bytes, { flag: 'wx' });
  }
  // This is the completion marker, not an assertion of native qualification.
  writeFileSync(join(directory, 'opencrew-manifest.json'), json(manifest), { flag: 'wx' });
  return { directory, manifest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [destination, flag, ...extra] = process.argv.slice(2);
  if (!destination || extra.length || (flag !== undefined && !['--core-only', '--supervision-stage'].includes(flag))) {
    console.error('Usage: node scripts/build-opencrew.mjs <new-output-directory> [--core-only|--supervision-stage]');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(buildOpenCrew(destination, { coreOnly: flag === '--core-only', supervisionStage: flag === '--supervision-stage' }))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
