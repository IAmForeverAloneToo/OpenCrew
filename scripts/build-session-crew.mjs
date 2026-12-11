import { createHash, createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = '0.4.0-dev';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const CORE_MODULES = Object.freeze(`activation-permit activation-schema assignments crew-board crew-panel crew-runs delivery
  hire-policy manager-controls peer-text release-profile requests run-mode server stage-mailbox standalone-hire
  store-utils supervision-release-guard worker-model worker-placement`.split(/\s+/).map(name => `${name}.js`));

function decisionStagePin(value) {
  const refused = 'Private playbook decision qualification requires a canonical Ed25519 SPKI public key.';
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{59}$/.test(value)) throw new Error(refused);
  const der = Buffer.from(value, 'base64url');
  let key;
  try { key = createPublicKey({ key: der, format: 'der', type: 'spki' }); }
  catch { throw new Error(refused); }
  if (key.asymmetricKeyType !== 'ed25519' || !Buffer.from(key.export({ format: 'der', type: 'spki' })).equals(der) ||
      der.toString('base64url') !== value) throw new Error(refused);
  return value;
}

export function assertRunReleaseBoundary(releaseVersion, entries) {
  if (/^0\.3\./.test(releaseVersion) && (entries.has('dist/crew-runs.js') || entries.has('dist/run-mode.js') ||
      /\brunAdapter\b/.test(entries.get('dist/assignments.js')?.toString('utf8') ?? ''))) {
    throw new Error('A 0.3.x package cannot ship run code. Rebuild the hotfix from its release commit.');
  }
}

// Build a relocatable plugin from source. No downloads, edits to the installed
// plugin, or dependence on previously installed dist files. Fail if the output
// already exists; installation is an independent, native qualification gate.
export function buildSessionCrew(destination, { coreOnly = false, activation = false, supervisionStage = false, supervisionCutover = false, supervisionRelease = false, playbookStage = false, playbookDecisionStagePublicKey, organizationStage = false, organizationBudgetStage = false, organizationAlertsStage = false, organizationScheduleStage = false } = {}) {
  if (typeof destination !== 'string' || !destination.trim()) throw new Error('Provide a new output directory.');
  if (typeof playbookStage !== 'boolean' || (playbookStage && (coreOnly || activation || supervisionStage || supervisionCutover || supervisionRelease))) {
    throw new Error('The private playbook stage cannot be combined with another package profile.');
  }
  // Test-harness-only option, deliberately not part of the builder CLI.
  const witnessEnabled = playbookDecisionStagePublicKey !== undefined;
  if (typeof organizationStage !== 'boolean' || (organizationStage && (!playbookStage || witnessEnabled))) {
    throw new Error('The organization fixture requires the private keyless playbook stage.');
  }
  if (typeof organizationBudgetStage !== 'boolean' || (organizationBudgetStage && !organizationStage)) {
    throw new Error('Budget qualification requires the explicit private organization stage.');
  }
  if (typeof organizationAlertsStage !== 'boolean' || (organizationAlertsStage && !organizationStage)) {
    throw new Error('Alert qualification requires the explicit private organization stage.');
  }
  if (typeof organizationScheduleStage !== 'boolean' || (organizationScheduleStage && !(organizationAlertsStage && organizationBudgetStage))) {
    throw new Error('Schedule qualification requires the explicit private organization alerts and budget stage.');
  }
  if (witnessEnabled && !playbookStage) throw new Error('The decision witness is only available in the private playbook stage.');
  const witnessPin = witnessEnabled ? decisionStagePin(playbookDecisionStagePublicKey) : null;
  if (typeof activation !== 'boolean') throw new TypeError('The "activation" build option must be a boolean.');
  if (typeof supervisionCutover !== 'boolean') throw new TypeError('The "supervisionCutover" build option must be a boolean.');
  if (typeof supervisionRelease !== 'boolean') throw new TypeError('The "supervisionRelease" build option must be a boolean.');
  if (typeof supervisionStage !== 'boolean' || (supervisionStage && (activation || coreOnly))) throw new Error('Supervision stage is incompatible with activation or core-only builds.');
  // The supervision cutover candidate is the frozen 0.5.0-rc.1 same-data
  // qualification build: profile supervision-cutover-qualification, manifest
  // schema 2, mailbox schema 2. It is exclusive with every other lane and
  // ships no stage supervisor code; its runtime refuses to run anywhere
  // except the redirected private qualification home with both published
  // markers and a paused run policy.
  if (supervisionCutover && (activation || coreOnly || supervisionStage)) {
    throw new Error('The supervision cutover candidate is exclusive: it cannot be combined with activation, core-only or supervision-stage builds.');
  }
  // The supervision release is the frozen 0.5.0 production package: profile
  // supervision-release, manifest schema 2, mailbox schema 2. It is exclusive
  // with every other lane and ships only the nested production supervisor
  // modules plus their dependencies — never the offline signer, the stage
  // opt-in or any stage wrapper. Its runtime refuses to start without the
  // installer-published supervision-release.json v2 permit and the intact
  // 0.4 activation permit on the exact adopted schema-2 WAL mailbox.
  if (supervisionRelease && (activation || coreOnly || supervisionStage || supervisionCutover)) {
    throw new Error('The supervision release is exclusive: it cannot be combined with activation, core-only, supervision-stage or cutover builds.');
  }
  // The activation package is the explicit 0.4.0 opt-in: profile
  // activation-release, manifest schema 1, mailbox schema 2. It is a complete
  // release, never core-only, and the runtime it ships refuses to run without
  // the installer's published permit. Every other build stays development
  // (stage-fenced) bytes.
  if (activation && coreOnly) throw new Error('The activation package is a complete release and cannot be built core-only.');
  const pkgVersion = activation ? '0.4.0' : supervisionCutover ? '0.5.0-rc.1' : supervisionRelease ? '0.5.0' : version;
  const withDesktop = !coreOnly && !playbookStage;
  const source = join(root, 'src', 'messaging');
  const entries = new Map([
    ['index.js', Buffer.from('export { default, setup, server } from "./dist/index.js";\n')],
    ['LICENSE', readFileSync(join(root, 'LICENSE'))],
    ['README.md', readFileSync(join(root, 'docs', activation ? 'session-crew-activation-installer.md' :
      supervisionCutover ? 'session-crew-cutover-package.md' :
      supervisionRelease ? 'session-crew-supervision-release-package.md' : 'session-crew-package.md'))],
    ['package.json', json({
      name: 'opencode-session-link', version: pkgVersion, type: 'module', license: 'MIT',
      description: 'Session Crew: persistent workers and cross-session coordination for OpenCode',
      engines: { node: '>=24.20.0' }, main: './index.js',
      exports: { '.': './index.js', ...(withDesktop ? { './gui-experimental': './gui-experimental.cjs' } : {}) },
      files: ['index.js', 'dist', 'LICENSE', 'session-crew-manifest.json', ...(withDesktop ? ['gui-experimental.cjs', 'skills'] : [])],
    })],
  ]);
  const discovered = readdirSync(source).filter(name => /^[a-z][a-z0-9-]*\.js$/.test(name)).sort();
  if (JSON.stringify(discovered) !== JSON.stringify(CORE_MODULES)) {
    throw new Error('Session Crew core module inventory changed. Review the package allowlist before releasing.');
  }
  for (const name of CORE_MODULES) {
    entries.set(`dist/${name === 'server.js' ? 'index.js' : name}`, readFileSync(join(source, name)));
  }
  if (playbookStage) {
    entries.set('index.js', Buffer.from(`import core from './dist/index.js';
import { attachPlaybookStage } from './dist/playbooks/stage-host.js';
export const server = core.server;
export const setup = context => core.setup(context, undefined, undefined, attachPlaybookStage);
export default { ...core, setup };
`));
    for (const name of ['definitions.js', 'library.js', 'runs.js', 'host-tools.js', 'stage-host.js', 'graph-runs.js', 'flow-proofs.js', 'file-proofs.js']) {
      entries.set(`dist/playbooks/${name}`, readFileSync(join(source, 'playbooks', name)));
    }
    if (witnessEnabled) {
      entries.set('index.js', Buffer.from(`import core from './dist/index.js';
import { attachPlaybookStage } from './dist/playbooks/stage-host.js';
import { withPlaybookDecisionWitness } from './dist/playbooks/decision-witness-stage.js';
const attach = withPlaybookDecisionWitness(attachPlaybookStage, ${JSON.stringify(witnessPin)});
export const server = core.server;
export const setup = context => core.setup(context, undefined, undefined, attach);
export default { ...core, setup };
`));
      for (const name of ['decision-candidate.js', 'decision-receipt.js', 'decision-witness-stage.js']) {
        entries.set(`dist/playbooks/${name}`, readFileSync(join(source, 'playbooks', name)));
      }
    }
  }
  // Organization controls are exposed only in the explicit synthetic fixture.
  // Reuse core's existing, private playbook bootstrap fence; do not alter the
  // bytes or tooling of any default, installed, or signed witness profile.
  if (organizationStage) {
    const attachment = organizationAlertsStage ? 'attachOrganizationAlertsStage' : 'attachOrganizationStage';
    const module = organizationAlertsStage ? 'alerts-stage' : 'stage-host';
    entries.set('index.js', Buffer.from(`import core from './dist/index.js';
import { ${attachment} } from './dist/organization/${module}.js';
export const server = core.server;
export const setup = context => core.setup(context, undefined, undefined, ${organizationBudgetStage ? `(args) => ${attachment}(args, { qualifyBudget: true })` : attachment});
export default { ...core, setup };
`));
    for (const name of ['budget.js', 'goals.js', 'host-tools.js', 'queue.js', 'stage-host.js']) {
      entries.set(`dist/organization/${name}`, readFileSync(join(source, 'organization', name)));
    }
    if (organizationAlertsStage) {
      for (const name of ['alerts.js', 'alerts-stage.js']) {
        entries.set(`dist/organization/${name}`, readFileSync(join(source, 'organization', name)));
      }
    }
    if (organizationScheduleStage) {
      entries.set('index.js',Buffer.from(`import core from './dist/index.js';
import { setupOrganizationScheduleStage } from './dist/organization/schedules-stage.js';
export const server = core.server;
export const setup = context => setupOrganizationScheduleStage(context, core.setup);
export default { ...core, setup };
`));
      for (const name of ['schedules.js','schedules-stage.js']) {
        entries.set(`dist/organization/${name}`,readFileSync(join(source,'organization',name)));
      }
    }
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
  if (supervisionRelease) {
    // The production package loads its own nested supervisor entry. The
    // wrapper passes the production attach function explicitly in the third
    // setup slot so the stage slot stays unused; development and rc profiles
    // never receive it. The nested set is exactly the frozen production
    // supervisor catalog: no stage opt-in (host.js), no offline signer.
    entries.set('index.js', Buffer.from(`import core from './dist/index.js';
import { attachProductionSupervision } from './dist/supervision/production-host.js';
export const server = core.server;
export const setup = context => core.setup(context, undefined, attachProductionSupervision);
export default { ...core, setup };
`));
    for (const name of ['authority.js', 'author-plan.js', 'grant-file.js', 'grant.js', 'production-catalog.js',
      'production-host.js', 'production-permit.js', 'run-supervisor.js']) {
      const modulePath = join(source, 'supervision', name);
      if (!existsSync(modulePath)) throw new Error(`Release sources are incomplete: the supervision release cannot ship without src/messaging/supervision/${name}.`);
      entries.set(`dist/supervision/${name}`, readFileSync(modulePath));
    }
  }
  assertRunReleaseBoundary(pkgVersion, entries);
  if (!entries.has('dist/index.js')) throw new Error('Missing Session Crew server source.');
  if (withDesktop) {
    const gui = join(source, 'gui-experimental.cjs');
    const skill = join(root, 'skills', 'session-link-manager', 'SKILL.md');
    if (!existsSync(gui) || !existsSync(skill)) throw new Error('Release sources are incomplete. Use --core-only for synthetic server qualification, not installation.');
    entries.set('gui-experimental.cjs', readFileSync(gui));
    entries.set('skills/session-link-manager/SKILL.md', readFileSync(skill));
  }
  const manifest = { displayName: 'Session Crew', pluginID: 'opencode-session-link', version: pkgVersion, schemaVersion: supervisionCutover || supervisionRelease ? 2 : 1, mailboxSchemaVersion: 2,
    profile: playbookStage ? 'playbook-stage' : activation ? 'activation-release' : supervisionCutover ? 'supervision-cutover-qualification' : supervisionRelease ? 'supervision-release' : coreOnly ? 'core-qualification' : supervisionStage ? 'supervision-stage' : 'release',
    files: [...entries].map(([name, bytes]) => ({ path: name, sha256: sha256(bytes), bytes: bytes.length })) };
  const directory = resolve(destination);
  mkdirSync(directory);
  for (const [name, bytes] of entries) {
    const output = join(directory, name);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, bytes, { flag: 'wx' });
  }
  // This is the completion marker, not an assertion of native qualification.
  writeFileSync(join(directory, 'session-crew-manifest.json'), json(manifest), { flag: 'wx' });
  return { directory, manifest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [destination, flag, ...extra] = process.argv.slice(2);
  if (!destination || extra.length || (flag !== undefined && !['--core-only', '--activation', '--supervision-stage', '--supervision-cutover', '--supervision-release', '--playbook-stage'].includes(flag))) {
    console.error('Usage: node scripts/build-session-crew.mjs <new-output-directory> [--core-only|--activation|--supervision-stage|--supervision-cutover|--supervision-release|--playbook-stage]');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(buildSessionCrew(destination, { coreOnly: flag === '--core-only', activation: flag === '--activation', supervisionStage: flag === '--supervision-stage', supervisionCutover: flag === '--supervision-cutover', supervisionRelease: flag === '--supervision-release', playbookStage: flag === '--playbook-stage' }))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
