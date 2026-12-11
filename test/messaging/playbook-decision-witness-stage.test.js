// Synthetic contract tests for the Session Crew private optional operator
// decision witness (checkpoint 8b.2, source-only witness lane). No live
// OpenCode database, plugin, host, session, mailbox, evidence system, config
// or credential access, and no real operator keys: every Ed25519 key pair is
// generated in memory as a test fixture, every package, stage directory and
// mailbox is a synthetic copy under the approved temp root, and the attach
// function is an injected fake that reproduces the stage tool shapes.
//
// The witness module is exercised through a byte-verified copy inside a
// synthetic qualified stage package, because the running code must observe
// its own release manifest. The pure candidate-hash module is the parallel
// pure lane's src/messaging/playbooks/decision-candidate.js, and the test
// asserts the copy fidelity of every real file it loads.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign as signBytes } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { DECISION_PURPOSE, MAX_DECISION_RECEIPT_BYTES } from '../../src/messaging/playbooks/decision-receipt.js';
import { graphDecisionCandidateSha256 } from '../../src/messaging/playbooks/decision-candidate.js';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Captured before any fixture redirects the environment: fixture roots must
// always live under the approved real temp root, never under a previous
// fixture's redirected home (nesting would exceed Windows path limits).
const REAL_TEMP_ROOT = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
const read = file => fs.readFileSync(file);
const REAL_CANDIDATE = path.join(sourceRoot, 'src', 'messaging', 'playbooks', 'decision-candidate.js');
// The parallel pure lane's own digest function signs the synthetic receipts,
// so the fixture and the signing side can never drift apart.
const candidateHash = candidate => graphDecisionCandidateSha256(candidate);

const makeRunID = () => `pbgraph_${randomUUID()}`;

function makeCandidate(runID) {
  const digest = seed => sha256(Buffer.from(seed, 'utf8'));
  return {
    runID,
    manager: 'ses_manager0000000000000000000000',
    projectID: 'native-project',
    team: { id: 'alpha', revision: 1, digest: digest('team') },
    workflow: { id: 'beta', revision: 2, digest: digest('workflow') },
    outputs: [
      { stepID: 's1', generation: 1, worker: 'ses_worker00000000000000000000',
        assignmentID: `asg_${randomUUID()}`, attemptID: `att_${randomUUID()}`, reportID: `rpt_${randomUUID()}`,
        reportSha256: digest('report-1'), fileSha256: null },
      { stepID: 's2', generation: 2, worker: 'ses_worker11111111111111111111',
        assignmentID: `asg_${randomUUID()}`, attemptID: `att_${randomUUID()}`, reportID: `rpt_${randomUUID()}`,
        reportSha256: digest('report-2'), fileSha256: digest('file-2') },
    ],
  };
}

// An injected fake of the trusted stage attach: the exact frozen tool array
// shape, with an injectable decision result and call recording. The same
// frozen array is returned on every call so tool identity can be compared.
function makeStageAttach(resultRef, calls) {
  let tools;
  const build = () => Object.freeze([
    Object.freeze({
      name: 'session_link_playbook_list',
      description: 'test list tool',
      input: Object.freeze({}),
      execute: Object.freeze(async () => ({ content: '[]' })),
    }),
    Object.freeze({
      name: 'session_link_playbook_run',
      description: 'test run tool',
      input: Object.freeze({}),
      execute: Object.freeze(async input => {
        if (input?.action === 'decision') {
          if (resultRef.value?.__throw) throw new Error(resultRef.value.__throw);
          return { content: JSON.stringify(resultRef.value) };
        }
        if (input?.action === 'advance') return { content: JSON.stringify({ advanced: true }) };
        throw new Error('unsupported action');
      }),
    }),
  ]);
  return args => {
    calls.push(args);
    tools ??= build();
    return tools;
  };
}

async function makeWitness(t, options = {}) {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const root = fs.mkdtempSync(path.join(REAL_TEMP_ROOT, 'crew-witness-'));
  const home = path.join(root, `sc-activation-qualification-${suffix}`, 'home');
  const local = path.join(home, 'AppData', 'Local');
  const stageDir = path.join(local, 'Temp', 'opencode', `crew-playbook-${suffix}`);
  fs.mkdirSync(stageDir, { recursive: true });
  const dbPath = path.join(stageDir, 'mailbox.db');
  const db = new DatabaseSync(dbPath);
  const saved = { USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA,
    OPENCODE_SIMULATE: process.env.OPENCODE_SIMULATE };
  const pkgDir = path.join(root, `pkg-${suffix}`);
  const entries = new Map([
    ['dist/release-profile.js', read(path.join(sourceRoot, 'src', 'messaging', 'release-profile.js'))],
    ['dist/stage-mailbox.js', read(path.join(sourceRoot, 'src', 'messaging', 'stage-mailbox.js'))],
    ['dist/playbooks/decision-witness-stage.js', read(path.join(sourceRoot, 'src', 'messaging', 'playbooks', 'decision-witness-stage.js'))],
    ['dist/playbooks/decision-receipt.js', read(path.join(sourceRoot, 'src', 'messaging', 'playbooks', 'decision-receipt.js'))],
    ['dist/playbooks/decision-candidate.js', read(REAL_CANDIDATE)],
  ]);
  for (const [name, bytes] of entries) {
    fs.mkdirSync(path.dirname(path.join(pkgDir, name)), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, name), bytes);
  }
  let manifestSha256 = null;
  if (options.manifest !== false) {
    const files = [...entries].map(([file, bytes]) => ({ path: file, sha256: sha256(bytes), bytes: bytes.length }))
      .filter(entry => !(options.dropWitnessEntry && entry.path === 'dist/playbooks/decision-witness-stage.js'));
    const manifest = { displayName: 'Session Crew', pluginID: 'opencode-session-link', version: '0.4.0-dev',
      schemaVersion: 1, mailboxSchemaVersion: 2, profile: options.profile ?? 'playbook-stage', files };
    const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(pkgDir, 'session-crew-manifest.json'), bytes);
    manifestSha256 = sha256(bytes);
  }
  // Redirect the private stage home exactly the way the native stage fence
  // expects, inside this test process only.
  process.env.USERPROFILE = home;
  process.env.LOCALAPPDATA = local;
  process.env.OPENCODE_SIMULATE = '1';
  const witness = await import(pathToFileURL(path.join(pkgDir, 'dist', 'playbooks', 'decision-witness-stage.js')).href);
  const stage = {
    root, home, local, stageDir, dbPath, db, pkgDir, witness, manifestSha256, suffix,
    usedRealCandidate: fs.existsSync(REAL_CANDIDATE),
    dispose() {
      try { db.close(); } catch {}
      if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE;
      if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = saved.LOCALAPPDATA;
      if (saved.OPENCODE_SIMULATE === undefined) delete process.env.OPENCODE_SIMULATE; else process.env.OPENCODE_SIMULATE = saved.OPENCODE_SIMULATE;
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  t.after(() => stage.dispose());
  return stage;
}

function mailboxIdentityOf(dbPath) {
  const stat = fs.statSync(dbPath, { bigint: true });
  return { dev: stat.dev.toString(), ino: stat.ino.toString() };
}

function makePayload(stage, candidate, overrides = {}) {
  return {
    version: 1, purpose: DECISION_PURPOSE, decisionID: randomUUID(), runID: candidate.runID,
    packageSha256: stage.manifestSha256, mailboxIdentity: mailboxIdentityOf(stage.dbPath),
    candidateSha256: candidateHash(candidate), decision: 'accept', decidedAt: Date.now() - 60_000, ...overrides,
  };
}

function signReceipt(payload, privateKey) {
  const signature = signBytes(null, Buffer.from(JSON.stringify(payload), 'utf8'), privateKey).toString('base64url');
  return Buffer.from(JSON.stringify({ payload, signature }), 'utf8');
}

function writeReceipt(stage, runID, bytes) {
  fs.mkdirSync(path.join(stage.stageDir, 'decision-receipts'), { recursive: true });
  fs.writeFileSync(path.join(stage.stageDir, 'decision-receipts', `${runID}.json`), bytes);
}

async function runToolOf(tools) {
  return tools.find(tool => tool.name === 'session_link_playbook_run');
}

async function decide(tools, input) {
  const run = await runToolOf(tools);
  const result = await run.execute(input ?? { action: 'decision' }, {});
  return JSON.parse(result.content);
}

const ready = (runID, candidate) => ({ value: { runID, state: 'ready_for_decision', candidate } });

test('the fixture package loads real bytes and the module exports only the witness wrapper', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  assert.equal(sha256(read(path.join(stage.pkgDir, 'dist', 'playbooks', 'decision-witness-stage.js'))),
    sha256(read(path.join(sourceRoot, 'src', 'messaging', 'playbooks', 'decision-witness-stage.js'))));
  assert.equal(sha256(read(path.join(stage.pkgDir, 'dist', 'playbooks', 'decision-receipt.js'))),
    sha256(read(path.join(sourceRoot, 'src', 'messaging', 'playbooks', 'decision-receipt.js'))));
  assert.equal(sha256(read(path.join(stage.pkgDir, 'dist', 'release-profile.js'))),
    sha256(read(path.join(sourceRoot, 'src', 'messaging', 'release-profile.js'))));
  assert.deepEqual(Object.keys(stage.witness).sort(), ['withPlaybookDecisionWitness']);
});

test('the authored module imports directly once the pure lane lands', { skip: process.platform !== 'win32' }, async t => {
  if (!fs.existsSync(REAL_CANDIDATE)) t.skip('pure lane decision-candidate.js has not landed yet');
  const module = await import(pathToFileURL(REAL_CANDIDATE).href);
  assert.equal(typeof module.graphDecisionCandidateSha256, 'function');
  const authored = await import(pathToFileURL(path.join(sourceRoot, 'src', 'messaging', 'playbooks', 'decision-witness-stage.js')).href);
  assert.equal(typeof authored.withPlaybookDecisionWitness, 'function');
});

test('the wrapper validates its trusted inputs before any attach runs', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const { withPlaybookDecisionWitness } = stage.witness;
  assert.throws(() => withPlaybookDecisionWitness(null, 'key'), /trusted playbook stage attach function/);
  const pair = generateKeyPairSync('ed25519');
  const pin = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  for (const value of ['', 'A'.repeat(59), `${pin}=`, `${pin}\n`,
    pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey]) {
    assert.throws(() => withPlaybookDecisionWitness(() => [], value), /Ed25519|operator key/, JSON.stringify(String(value).slice(0, 20)));
  }
  assert.equal(typeof withPlaybookDecisionWitness(() => [], pin), 'function');
  assert.equal(typeof withPlaybookDecisionWitness(() => [], pair.publicKey), 'function');
});

test('a tree without a qualified stage manifest fails closed before any attach', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t, { manifest: false });
  const calls = [];
  const attach = withWitness(stage, makeStageAttach({}, calls));
  assert.throws(() => attach({ db: stage.db }), /no release manifest/);
  assert.equal(calls.length, 0);
});

test('a manifest of another profile or without the witness module is refused', { skip: process.platform !== 'win32' }, async t => {
  const foreign = await makeWitness(t, { profile: 'release' });
  assert.throws(() => withWitness(foreign, makeStageAttach({}, []))({ db: foreign.db }), /private playbook-stage profile/);
  const unlisted = await makeWitness(t, { dropWitnessEntry: true });
  assert.throws(() => withWitness(unlisted, makeStageAttach({}, []))({ db: unlisted.db }), /must include dist\/playbooks\/decision-witness-stage\.js/);
});

test('drifted package bytes are refused at attach', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  fs.appendFileSync(path.join(stage.pkgDir, 'dist', 'playbooks', 'decision-receipt.js'), '\n// drift\n');
  assert.throws(() => withWitness(stage, makeStageAttach({}, []))({ db: stage.db }), /does not match the release manifest/);
});

test('a mailbox outside the private stage directory is refused', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const plain = path.join(stage.root, 'plain');
  fs.mkdirSync(plain, { recursive: true });
  const outside = new DatabaseSync(path.join(plain, 'mailbox.db'));
  const memory = new DatabaseSync(':memory:');
  const otherName = new DatabaseSync(path.join(stage.stageDir, 'crew.db'));
  try {
    assert.throws(() => withWitness(stage, makeStageAttach({}, []))({ db: outside }), /dedicated private playbook stage/);
    assert.throws(() => withWitness(stage, makeStageAttach({}, []))({ db: memory }), /file-backed stage mailbox main database/);
    assert.throws(() => withWitness(stage, makeStageAttach({}, []))({ db: otherName }), /canonical mailbox\.db/);
  } finally {
    for (const handle of [outside, memory, otherName]) { try { handle.close(); } catch {} }
  }
});

test('attach wraps only the existing run tool and preserves every other descriptor by identity', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const result = ready(makeRunID(), makeCandidate(makeRunID()));
  const fake = makeStageAttach(result, []);
  const baseTools = fake({ db: stage.db });
  const tools = withWitness(stage, fake)({ db: stage.db });
  assert.ok(Object.isFrozen(tools));
  assert.equal(tools.length, baseTools.length);
  assert.equal(tools[0], baseTools[0]);
  assert.notEqual(tools[1], baseTools[1]);
  assert.equal(tools[1].name, 'session_link_playbook_run');
  assert.equal(tools[1].description, baseTools[1].description);
  assert.equal(tools[1].input, baseTools[1].input);
  assert.notEqual(tools[1].execute, baseTools[1].execute);
});

test('a ready candidate with no reserved receipt reads awaiting_receipt and preserves the candidate exactly', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  const tools = withWitness(stage, makeStageAttach(ready(runID, candidate), []))({ db: stage.db });
  const result = await decide(tools);
  assert.deepEqual(result, { runID, state: 'ready_for_decision', candidate,
    operatorDecision: { state: 'awaiting_receipt' } });
  assert.equal(fs.existsSync(path.join(stage.stageDir, 'decision-receipts')), false);
});

test('an empty reserved receipt directory is also awaiting_receipt', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  fs.mkdirSync(path.join(stage.stageDir, 'decision-receipts'), { recursive: true });
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  const tools = withWitness(stage, makeStageAttach(ready(runID, candidate), []))({ db: stage.db });
  assert.deepEqual((await decide(tools)).operatorDecision, { state: 'awaiting_receipt' });
});

test('an authentic signed accept receipt reports accepted with the exact decision identity', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  const payload = makePayload(stage, candidate);
  writeReceipt(stage, runID, signReceipt(payload, operator.privateKey));
  const tools = withWitness(stage, makeStageAttach(ready(runID, candidate), []), operator.publicKey)({ db: stage.db });
  const result = await decide(tools);
  assert.equal(result.state, 'ready_for_decision');
  assert.deepEqual(result.candidate, candidate);
  assert.deepEqual(result.operatorDecision, { state: 'accepted', decisionID: payload.decisionID, decidedAt: payload.decidedAt });
});

test('an authentic signed decline receipt reports declined', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  const payload = makePayload(stage, candidate, { decision: 'decline' });
  writeReceipt(stage, runID, signReceipt(payload, operator.privateKey));
  const tools = withWitness(stage, makeStageAttach(ready(runID, candidate), []), operator.publicKey)({ db: stage.db });
  assert.deepEqual((await decide(tools)).operatorDecision, { state: 'declined', decisionID: payload.decisionID, decidedAt: payload.decidedAt });
});

test('a receipt signed by a different operator key is unverified', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  writeReceipt(stage, runID, signReceipt(makePayload(stage, candidate), generateKeyPairSync('ed25519').privateKey));
  const tools = withWitness(stage, makeStageAttach(ready(runID, candidate), []), generateKeyPairSync('ed25519').publicKey)({ db: stage.db });
  assert.deepEqual((await decide(tools)).operatorDecision, { state: 'receipt_unverified' });
});

test('a receipt bound to different outputs, mailbox, package or clock is unverified', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const pin = operator.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const mismatched = async overrides => {
    const runID = makeRunID();
    const candidate = makeCandidate(runID);
    const payload = makePayload(stage, candidate, overrides.payload ?? {});
    writeReceipt(stage, runID, signReceipt(payload, operator.privateKey));
    const tools = withWitness(stage, makeStageAttach(ready(runID, overrides.base ?? candidate), []), pin)({ db: stage.db });
    assert.deepEqual((await decide(tools)).operatorDecision, { state: 'receipt_unverified' }, JSON.stringify(overrides));
  };
  await mismatched({ payload: { runID: makeRunID() } });
  await mismatched({ payload: { candidateSha256: sha256(Buffer.from('other')) } });
  await mismatched({ base: makeCandidate(makeRunID()) });
  await mismatched({ payload: { packageSha256: '0'.repeat(64) } });
  await mismatched({ payload: { mailboxIdentity: { dev: '2049', ino: '17605477609832341002' } } });
  await mismatched({ payload: { decidedAt: Date.now() + 3_600_000 } });
});

test('a later coherent manifest cannot rebind an already attached verifier', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  const tools = withWitness(stage,makeStageAttach(ready(runID,candidate),[]),operator.publicKey)({db:stage.db});
  const manifestFile = path.join(stage.pkgDir,'session-crew-manifest.json');
  const manifest = JSON.parse(read(manifestFile));
  // Same qualified code inventory, different manifest bytes. A loaded process
  // may only verify receipts for the digest it actually bound at attach.
  const replacement = Buffer.from(JSON.stringify(manifest));
  assert.notEqual(sha256(replacement),stage.manifestSha256);
  fs.writeFileSync(manifestFile,replacement);
  writeReceipt(stage,runID,signReceipt(makePayload(stage,candidate,{packageSha256:sha256(replacement)}),operator.privateKey));
  assert.deepEqual((await decide(tools)).operatorDecision,{state:'receipt_unverified'});
});

test('receipt validation does not reopen the input by pathname for an unbounded read', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  writeReceipt(stage,runID,signReceipt(makePayload(stage,candidate),operator.privateKey));
  const tools = withWitness(stage,makeStageAttach(ready(runID,candidate),[]),operator.publicKey)({db:stage.db});
  const inputPath=path.join(stage.stageDir,'decision-receipts',`${runID}.json`);
  const readFile=fs.readFileSync;
  let pathRead=0;
  fs.readFileSync=function (file,...args){
    if(file===inputPath) pathRead++;
    return readFile(file,...args);
  };
  syncBuiltinESMExports();
  try { assert.equal((await decide(tools)).operatorDecision.state,'accepted'); }
  finally { fs.readFileSync=readFile;syncBuiltinESMExports(); }
  assert.equal(pathRead,0);
});

test('malformed, linked or oversized receipt files are unverified', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const pin = operator.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const attach = result => withWitness(stage, makeStageAttach(result, []), pin)({ db: stage.db });
  const malformed = makeRunID();
  writeReceipt(stage, malformed, Buffer.from('this is not json', 'utf8'));
  assert.deepEqual((await decide(attach(ready(malformed, makeCandidate(malformed))))).operatorDecision, { state: 'receipt_unverified' });
  const tampered = makeRunID();
  const candidate = makeCandidate(tampered);
  const bytes = signReceipt(makePayload(stage, candidate), operator.privateKey);
  writeReceipt(stage, tampered, Buffer.concat([bytes.subarray(0, -3), Buffer.from('xyz')]));
  assert.deepEqual((await decide(attach(ready(tampered, candidate)))).operatorDecision, { state: 'receipt_unverified' });
  const oversized = makeRunID();
  writeReceipt(stage, oversized, Buffer.alloc(MAX_DECISION_RECEIPT_BYTES + 1, 0x61));
  assert.deepEqual((await decide(attach(ready(oversized, makeCandidate(oversized))))).operatorDecision, { state: 'receipt_unverified' });
  const linked = makeRunID();
  const linkedCandidate = makeCandidate(linked);
  writeReceipt(stage, linked, signReceipt(makePayload(stage, linkedCandidate), operator.privateKey));
  fs.linkSync(path.join(stage.stageDir, 'decision-receipts', `${linked}.json`),
    path.join(stage.stageDir, 'decision-receipts', `hardlink-${linked}.json`));
  assert.deepEqual((await decide(attach(ready(linked, linkedCandidate)))).operatorDecision, { state: 'receipt_unverified' });
  const symlinked = makeRunID();
  const symlinkTarget = path.join(stage.stageDir, `target-${symlinked}.json`);
  fs.writeFileSync(symlinkTarget, signReceipt(makePayload(stage, makeCandidate(symlinked)), operator.privateKey));
  try {
    fs.symlinkSync(symlinkTarget, path.join(stage.stageDir, 'decision-receipts', `${symlinked}.json`), 'file');
    assert.deepEqual((await decide(attach(ready(symlinked, makeCandidate(symlinked))))).operatorDecision, { state: 'receipt_unverified' });
  } catch (error) {
    assert.equal(error.code, 'EPERM');
  }
  const aliased = makeRunID();
  const realDirectory = path.join(stage.stageDir, 'receipts-real');
  fs.mkdirSync(realDirectory, { recursive: true });
  fs.writeFileSync(path.join(realDirectory, `${aliased}.json`),
    signReceipt(makePayload(stage, makeCandidate(aliased)), operator.privateKey));
  try {
    fs.rmSync(path.join(stage.stageDir, 'decision-receipts'), { recursive: true });
    fs.symlinkSync(realDirectory, path.join(stage.stageDir, 'decision-receipts'), 'junction');
    assert.deepEqual((await decide(attach(ready(aliased, makeCandidate(aliased))))).operatorDecision, { state: 'receipt_unverified' });
  } catch (error) {
    assert.equal(error.code, 'EPERM');
  }
});

test('a not-ready decision never consults a receipt and stays byte-identical', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  writeReceipt(stage, runID, signReceipt(makePayload(stage, candidate), operator.privateKey));
  const notReady = { value: { runID, state: 'not_ready' } };
  const base = makeStageAttach(notReady, []);
  const tools = withWitness(stage, base, operator.publicKey)({ db: stage.db });
  const run = await runToolOf(tools);
  const result = await run.execute({ action: 'decision' }, {});
  assert.deepEqual(JSON.parse(result.content), { runID, state: 'not_ready' });
  assert.equal('operatorDecision' in JSON.parse(result.content), false);
});

test('other actions and forged operator fields pass through unchanged', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  const tools = withWitness(stage, makeStageAttach(ready(runID, candidate), []))({ db: stage.db });
  const run = await runToolOf(tools);
  assert.deepEqual(JSON.parse((await run.execute({ action: 'advance' }, {})).content), { advanced: true });
  const forged = await run.execute({ action: 'decision', run_id: runID, operator: 'accept', publicKey: 'forged' }, {});
  const parsed = JSON.parse(forged.content);
  assert.equal(parsed.operatorDecision.state, 'awaiting_receipt');
  assert.equal('operator' in parsed, false);
});

test('only the exact run receipt is consulted, never a sibling run', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const other = makeRunID();
  writeReceipt(stage, other, signReceipt(makePayload(stage, makeCandidate(other)), operator.privateKey));
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  const tools = withWitness(stage, makeStageAttach(ready(runID, candidate), []), operator.publicKey)({ db: stage.db });
  assert.deepEqual((await decide(tools)).operatorDecision, { state: 'awaiting_receipt' });
});

test('package drift after attach downgrades the consult to receipt_unverified without touching the base result', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  writeReceipt(stage, runID, signReceipt(makePayload(stage, candidate), operator.privateKey));
  const tools = withWitness(stage, makeStageAttach(ready(runID, candidate), []), operator.publicKey)({ db: stage.db });
  assert.equal((await decide(tools)).operatorDecision.state, 'accepted');
  fs.appendFileSync(path.join(stage.pkgDir, 'dist', 'release-profile.js'), '\n// drift\n');
  const after = await decide(tools);
  assert.equal(after.state, 'ready_for_decision');
  assert.deepEqual(after.candidate, candidate);
  assert.deepEqual(after.operatorDecision, { state: 'receipt_unverified' });
});

test('a dead or replaced mailbox connection downgrades to receipt_unverified', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  writeReceipt(stage, runID, signReceipt(makePayload(stage, candidate), operator.privateKey));
  const tools = withWitness(stage, makeStageAttach(ready(runID, candidate), []), operator.publicKey)({ db: stage.db });
  assert.equal((await decide(tools)).operatorDecision.state, 'accepted');
  stage.db.close();
  assert.deepEqual((await decide(tools)).operatorDecision, { state: 'receipt_unverified' });
});

test('an invalid runID in a base result passes through untouched', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const forged = { value: { runID: 'pbgraph_../../escape', state: 'ready_for_decision', candidate: makeCandidate(makeRunID()) } };
  const tools = withWitness(stage, makeStageAttach(forged, []))({ db: stage.db });
  const run = await runToolOf(tools);
  const result = await run.execute({ action: 'decision' }, {});
  assert.equal(result.content, JSON.stringify(forged.value));
  assert.equal(fs.existsSync(path.join(stage.root, 'escape.json')), false);
});

test('a base refusal propagates without consulting any receipt', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const runID = makeRunID();
  writeReceipt(stage, runID, signReceipt(makePayload(stage, makeCandidate(runID)), generateKeyPairSync('ed25519').privateKey));
  const refusing = { value: { __throw: 'Decision readiness is only available for an exact graph run.' } };
  const tools = withWitness(stage, makeStageAttach(refusing, []))({ db: stage.db });
  const run = await runToolOf(tools);
  await assert.rejects(() => run.execute({ action: 'decision' }, {}), /Decision readiness is only available for an exact graph run/);
});

test('no writes happen anywhere during a full positive consult', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  const receiptBytes = signReceipt(makePayload(stage, candidate), operator.privateKey);
  writeReceipt(stage, runID, receiptBytes);
  const receiptPath = path.join(stage.stageDir, 'decision-receipts', `${runID}.json`);
  const beforeEntries = fs.readdirSync(stage.stageDir, { recursive: true }).sort();
  const beforeBytes = read(receiptPath);
  const beforeSize = fs.statSync(stage.dbPath).size;
  const tools = withWitness(stage, makeStageAttach(ready(runID, candidate), []), operator.publicKey)({ db: stage.db });
  assert.equal((await decide(tools)).operatorDecision.state, 'accepted');
  assert.deepEqual(fs.readdirSync(stage.stageDir, { recursive: true }).sort(), beforeEntries);
  assert.deepEqual(read(receiptPath), beforeBytes);
  assert.equal(fs.statSync(stage.dbPath).size, beforeSize);
});

test('a byte-identical second package instance reaches the same accepted decision', { skip: process.platform !== 'win32' }, async t => {
  const stage = await makeWitness(t);
  const operator = generateKeyPairSync('ed25519');
  const pin = operator.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const runID = makeRunID();
  const candidate = makeCandidate(runID);
  writeReceipt(stage, runID, signReceipt(makePayload(stage, candidate), operator.privateKey));
  const first = withWitness(stage, makeStageAttach(ready(runID, candidate), []), pin)({ db: stage.db });
  const secondRoot = path.join(stage.root, `pkg-copy-${stage.suffix}`);
  fs.cpSync(stage.pkgDir, secondRoot, { recursive: true });
  const witnessCopy = await import(pathToFileURL(path.join(secondRoot, 'dist', 'playbooks', 'decision-witness-stage.js')).href);
  const second = witnessCopy.withPlaybookDecisionWitness(makeStageAttach(ready(runID, candidate), []), pin)({ db: stage.db });
  assert.deepEqual(await decide(first), await decide(second));
  assert.equal((await decide(second)).operatorDecision.state, 'accepted');
});

function withWitness(stage, attach, publicKey) {
  const key = publicKey ?? generateKeyPairSync('ed25519').publicKey;
  return stage.witness.withPlaybookDecisionWitness(attach, key);
}
