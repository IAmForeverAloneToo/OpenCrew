// Synthetic contract tests for the Session Crew graph decision candidate
// digest (checkpoint 8b.2, pure source-only lane). No live OpenCode
// database, plugin, host, session, mailbox, file, API, evidence, config or
// credential access, and no real operator keys: the only Ed25519 key pair is
// generated in memory as a throwaway fixture for the read-only receipt-seam
// compatibility proof. The detached receipt prototype itself is exercised
// exactly as shipped (read-only); nothing here modifies that seam.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign as signBytes } from 'node:crypto';
import test from 'node:test';
import * as decisionCandidate from '../../src/messaging/playbooks/decision-candidate.js';
import * as decisionReceipt from '../../src/messaging/playbooks/decision-receipt.js';

const { graphDecisionCandidateSha256, GRAPH_DECISION_CANDIDATE_DOMAIN,
  MAX_DECISION_CANDIDATE_JSON_BYTES, MAX_DECISION_CANDIDATE_OUTPUTS } = decisionCandidate;
const { verifyDecisionReceipt, DECISION_PURPOSE } = decisionReceipt;

const DOMAIN = 'session-crew/graph-decision-candidate-v1';
// Frozen expectation for the fixed base fixture below; regenerating the
// fixture values must regenerate this digest, never hand-edit it.
const FROZEN_BASE_DIGEST = 'a69ab46f86a62401a6a95358d57467312bd139e01a54868fd6fc3af896757a7f';
const NOW = 1_800_000_000_000;

function newHex(seed, length = 64) {
  return Array.from({ length }, (_, index) =>
    '0123456789abcdef'[(seed.charCodeAt(index % seed.length) + index) % 16]).join('');
}

function seededV4(seed) {
  const h = newHex(seed, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}` +
    `-${'89ab'[h.charCodeAt(16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const BASE = {
  runID: 'pbgraph_3f2a1c9e-7b4d-4e5f-9a8b-0c1d2e3f4a5b',
  manager: 'ses_manager1A2b3C4d5E6f7',
  projectID: 'project-2026.one:two',
  team: { id: 'release-team', revision: 3, digest: newHex('team') },
  workflow: { id: 'release-graph', revision: 7, digest: newHex('workflow') },
  outputs: [
    {
      stepID: 'draft', generation: 1, worker: 'ses_workerA000000000001',
      assignmentID: 'asg_11111111-2222-4333-8444-555555555555',
      attemptID: 'att_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      reportID: 'rpt_01234567-89ab-4cde-9f01-23456789abcd',
      reportSha256: newHex('report-draft'), fileSha256: null,
    },
    {
      stepID: 'review', generation: 1, worker: 'ses_workerB000000000002',
      assignmentID: 'asg_66666666-7777-4888-8999-aaaaaaaaaaaa',
      attemptID: 'att_bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      reportID: 'rpt_fedcba98-7654-4321-8fed-cba987654321',
      reportSha256: newHex('report-review'), fileSha256: newHex('file-review'),
    },
    {
      stepID: 'final', generation: 2, worker: 'ses_workerC000000000003',
      assignmentID: 'asg_aaaa0000-bbbb-4ccc-8ddd-eeeeffff0000',
      attemptID: 'att_cccccccc-dddd-4eee-8fff-0000aaaaaaaa',
      reportID: 'rpt_1234fedc-ba98-4765-8432-10fedcba9876',
      reportSha256: newHex('report-final'), fileSha256: newHex('file-final'),
    },
  ],
};

const clone = value => structuredClone(value);
const mutate = (fn) => {
  const candidate = clone(BASE);
  fn(candidate);
  return candidate;
};

// Independent canonical composer: this deliberately does NOT reuse the
// module's serializer. It hand-assembles the exact compact JSON in the
// frozen 8b.1 field order with the outputs order preserved as given.
function independentCanonicalJSON(candidate) {
  const q = JSON.stringify;
  const outputs = candidate.outputs.map(o =>
    `{"stepID":${q(o.stepID)},"generation":${o.generation},"worker":${q(o.worker)}` +
    `,"assignmentID":${q(o.assignmentID)},"attemptID":${q(o.attemptID)}` +
    `,"reportID":${q(o.reportID)},"reportSha256":${q(o.reportSha256)}` +
    `,"fileSha256":${o.fileSha256 === null ? 'null' : q(o.fileSha256)}}`).join(',');
  return `{"runID":${q(candidate.runID)},"manager":${q(candidate.manager)}` +
    `,"projectID":${q(candidate.projectID)}` +
    `,"team":{"id":${q(candidate.team.id)},"revision":${candidate.team.revision}` +
    `,"digest":${q(candidate.team.digest)}}` +
    `,"workflow":{"id":${q(candidate.workflow.id)},"revision":${candidate.workflow.revision}` +
    `,"digest":${q(candidate.workflow.digest)}}` +
    `,"outputs":[${outputs}]}`;
}

function independentDigest(candidate) {
  return createHash('sha256')
    .update(DOMAIN, 'utf8')
    .update('\0', 'utf8')
    .update(independentCanonicalJSON(candidate), 'utf8')
    .digest('hex');
}

test('the module exports only the digest entry point and its three contract constants', () => {
  assert.deepEqual(Object.keys(decisionCandidate).sort(),
    ['GRAPH_DECISION_CANDIDATE_DOMAIN', 'MAX_DECISION_CANDIDATE_JSON_BYTES',
      'MAX_DECISION_CANDIDATE_OUTPUTS', 'graphDecisionCandidateSha256']);
  assert.equal(GRAPH_DECISION_CANDIDATE_DOMAIN, 'session-crew/graph-decision-candidate-v1');
  assert.equal(MAX_DECISION_CANDIDATE_OUTPUTS, 48);
  assert.equal(MAX_DECISION_CANDIDATE_JSON_BYTES, 32 * 1024);
});

test('the digest is the domain-separated canonical JSON hash, byte for byte', () => {
  const digest = graphDecisionCandidateSha256(BASE);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, independentDigest(BASE));
  assert.equal(digest, FROZEN_BASE_DIGEST);
  assert.equal(graphDecisionCandidateSha256(BASE), digest);
});

test('a different JavaScript property insertion order hashes identically', () => {
  const reordered = {
    outputs: [BASE.outputs[2], BASE.outputs[1], BASE.outputs[0]].map(o => {
      const entry = {};
      for (const key of ['fileSha256', 'reportSha256', 'reportID', 'attemptID',
        'assignmentID', 'worker', 'generation', 'stepID']) entry[key] = o[key];
      return entry;
    }),
    workflow: { digest: BASE.workflow.digest, revision: BASE.workflow.revision, id: BASE.workflow.id },
    team: { digest: BASE.team.digest, revision: BASE.team.revision, id: BASE.team.id },
    projectID: BASE.projectID,
    manager: BASE.manager,
    runID: BASE.runID,
  };
  // The array order still carries the same outputs in the same positions, so
  // only the key insertion order differs.
  reordered.outputs = [reordered.outputs[2], reordered.outputs[1], reordered.outputs[0]];
  assert.equal(graphDecisionCandidateSha256(reordered), graphDecisionCandidateSha256(BASE));

  const parsed = JSON.parse(JSON.stringify({
    manager: BASE.manager, runID: BASE.runID, outputs: BASE.outputs,
    team: BASE.team, workflow: BASE.workflow, projectID: BASE.projectID,
  }));
  assert.equal(graphDecisionCandidateSha256(parsed), graphDecisionCandidateSha256(BASE));
});

test('every content change changes the digest', () => {
  const base = graphDecisionCandidateSha256(BASE);
  const otherDigest = newHex('other-report');
  const otherV4 = seededV4('other');
  const changes = [
    c => { c.runID = 'pbgraph_4f2a1c9e-7b4d-4e5f-9a8b-0c1d2e3f4a5b'; },
    c => { c.manager = 'ses_otherManager1A2b3C4'; },
    c => { c.projectID = 'project-2027.one:two'; },
    c => { c.team.id = 'release-team2'; },
    c => { c.team.revision = 4; },
    c => { c.team.digest = otherDigest; },
    c => { c.workflow.id = 'release-graph2'; },
    c => { c.workflow.revision = 8; },
    c => { c.workflow.digest = otherDigest; },
    c => { c.outputs[0].stepID = 'draft2'; },
    c => { c.outputs[0].generation = 2; },
    c => { c.outputs[0].worker = 'ses_workerD000000000004'; },
    c => { c.outputs[0].assignmentID = `asg_${otherV4}`; },
    c => { c.outputs[0].attemptID = `att_${otherV4}`; },
    c => { c.outputs[0].reportID = `rpt_${otherV4}`; },
    c => { c.outputs[0].reportSha256 = otherDigest; },
    c => { c.outputs[0].fileSha256 = otherDigest; },
    c => { c.outputs[1].reportSha256 = otherDigest; },
    c => { c.outputs[2].worker = 'ses_workerE000000000005'; },
  ];
  for (const change of changes) {
    assert.notEqual(graphDecisionCandidateSha256(mutate(change)), base);
  }
});

test('the outputs order is preserved and never sorted', () => {
  const base = graphDecisionCandidateSha256(BASE);
  const swapped = mutate(c => {
    [c.outputs[0], c.outputs[1]] = [c.outputs[1], c.outputs[0]];
  });
  assert.notEqual(graphDecisionCandidateSha256(swapped), base);
  // The independent composer keeps the array order as given; matching it
  // proves the module hashed the swapped order rather than sorting it.
  assert.equal(graphDecisionCandidateSha256(swapped), independentDigest(swapped));

  const sorted = mutate(c => {
    c.outputs = [...c.outputs].sort((a, b) => a.stepID.localeCompare(b.stepID));
  });
  // BASE order is draft, review, final: not alphabetical, so sorting must
  // change the digest.
  assert.notEqual(graphDecisionCandidateSha256(sorted), base);
});

test('the output count is bounded at exactly 48 entries', () => {
  const makeOutput = index => ({
    stepID: `s${index}`, generation: 1, worker: `ses_worker${index}0000000000`,
    assignmentID: `asg_${seededV4(`asg-${index}`)}`,
    attemptID: `att_${seededV4(`att-${index}`)}`,
    reportID: `rpt_${seededV4(`rpt-${index}`)}`,
    reportSha256: newHex(`report-${index}`), fileSha256: null,
  });
  const atLimit = { ...clone(BASE), outputs: Array.from({ length: 48 }, (_, i) => makeOutput(i)) };
  const digest = graphDecisionCandidateSha256(atLimit);
  assert.equal(digest, independentDigest(atLimit));

  const overLimit = { ...clone(BASE), outputs: Array.from({ length: 49 }, (_, i) => makeOutput(i)) };
  assert.throws(() => graphDecisionCandidateSha256(overLimit), /1 to 48/);
  assert.throws(() => graphDecisionCandidateSha256(mutate(c => { c.outputs = []; })), /1 to 48/);
  assert.throws(() => graphDecisionCandidateSha256(mutate(c => { c.outputs = { 0: BASE.outputs[0] }; })),
    /1 to 48/);
});

test('a maximum-size candidate still hashes inside the canonical JSON bound', () => {
  const maxSession = `ses_${'A'.repeat(128)}`;
  const maxOutput = index => ({
    stepID: `s${String(index).padStart(2, '0')}${'c'.repeat(29)}`, generation: 2, worker: maxSession,
    assignmentID: `asg_${seededV4(`max-asg-${index}`)}`,
    attemptID: `att_${seededV4(`max-att-${index}`)}`,
    reportID: `rpt_${seededV4(`max-rpt-${index}`)}`,
    reportSha256: 'e'.repeat(64), fileSha256: 'd'.repeat(64),
  });
  const maxed = {
    runID: BASE.runID,
    manager: maxSession,
    projectID: `P${'.'.repeat(127)}`,
    team: { id: `t${'a'.repeat(31)}`, revision: 9007199254740991, digest: 'f'.repeat(64) },
    workflow: { id: `w${'b'.repeat(31)}`, revision: 9007199254740991, digest: 'f'.repeat(64) },
    outputs: Array.from({ length: 48 }, (_, i) => maxOutput(i)),
  };
  const digest = graphDecisionCandidateSha256(maxed);
  assert.equal(digest, independentDigest(maxed));
  // The per-field caps keep even a maximal valid candidate below the 32 KiB
  // defensive ceiling; the bound itself is enforced, not just implied.
  const bytes = Buffer.byteLength(independentCanonicalJSON(maxed), 'utf8');
  assert.ok(bytes > 25_000, `expected a near-maximal canonical JSON, got ${bytes} bytes`);
  assert.ok(bytes <= MAX_DECISION_CANDIDATE_JSON_BYTES,
    `maximal candidate must stay within the bound, got ${bytes} bytes`);
});

test('only exact plain own data is accepted, with no proxies or accessors', () => {
  const cases = [
    [() => null, /plain record/],
    [() => 'candidate', /plain record/],
    [() => 42, /plain record/],
    [() => [], /plain record/],
    [() => () => {}, /plain record/],
    [() => new (class Fixture {})(), /plain record/],
    [() => new Proxy(clone(BASE), {}), /plain record/],
    [() => new Proxy(clone(BASE.outputs[0]), {}) && mutate(c => { c.outputs[0] = new Proxy(c.outputs[0], {}); }), /plain record/],
    [() => mutate(c => { c.decision = 'accept'; }), /unknown/],
    [() => mutate(c => { c.team.note = 'extra'; }), /unknown/],
    [() => mutate(c => { c.workflow.state = 'ready'; }), /unknown/],
    [() => mutate(c => { c.outputs[0].text = 'raw report body'; }), /unknown/],
    [() => mutate(c => { delete c.manager; }), /missing/],
    [() => mutate(c => { delete c.team.digest; }), /missing/],
    [() => mutate(c => { delete c.outputs[0].reportID; }), /missing/],
    [() => mutate(c => { delete c.outputs; }), /missing/],
    [(c => () => c)(mutate(c => {
      Object.defineProperty(c, 'manager', { get: () => BASE.manager, enumerable: true });
    })), /accessors/],
    [(c => () => c)(mutate(c => {
      Object.defineProperty(c, 'manager', { value: BASE.manager, enumerable: false });
    })), /plain data/],
    [(c => () => c)(mutate(c => {
      Object.defineProperty(c, Symbol('extra'), { value: 1, enumerable: true });
    })), /symbol/],
    [() => mutate(c => { c.outputs[0] = 'plain output'; }), /plain record/],
    [() => mutate(c => { c.outputs.extra = 'property'; }), /extra properties/],
    [() => mutate(c => { c.outputs = new Proxy(c.outputs, {}); }), /1 to 48/],
  ];
  for (const [build, pattern] of cases) {
    assert.throws(() => graphDecisionCandidateSha256(build()), pattern);
  }
});

test('output slots are dense plain data and cannot run a getter or array subclass', () => {
  let touched = 0;
  const sparse = clone(BASE);
  delete sparse.outputs[0];
  assert.throws(() => graphDecisionCandidateSha256(sparse), /own data|dense/);
  const getter = clone(BASE);
  Object.defineProperty(getter.outputs,'0',{get(){touched++;return BASE.outputs[0]},enumerable:true});
  assert.throws(() => graphDecisionCandidateSha256(getter), /own data/);
  class ForeignArray extends Array { get constructorProbe(){touched++;} }
  const subclass = clone(BASE);
  subclass.outputs = ForeignArray.from(subclass.outputs);
  assert.throws(() => graphDecisionCandidateSha256(subclass), /plain array/);
  assert.equal(touched,0);
});

test('identifier, revision, digest and generation validation fails closed', () => {
  const cases = [
    [c => { c.runID = 'pbrun_3f2a1c9e-7b4d-4e5f-9a8b-0c1d2e3f4a5b'; }, /runID/],
    [c => { c.runID = 'PBGRAPH_3f2a1c9e-7b4d-4e5f-9a8b-0c1d2e3f4a5b'; }, /runID/],
    [c => { c.runID = 'pbgraph_3f2a1c9e-7b4d-5e5f-9a8b-0c1d2e3f4a5b'; }, /runID/],
    [c => { c.runID = 'pbgraph_3f2a1c9e-7b4d-4e5f-ce5f-0c1d2e3f4a5b'; }, /runID/],
    [c => { c.runID = 'pbgraph_00000000-0000-0000-0000-000000000000'; }, /runID/],
    [c => { c.manager = 'manager1A2b3C4d5E6f7'; }, /manager/],
    [c => { c.manager = `ses_${'A'.repeat(129)}`; }, /manager/],
    [c => { c.manager = 'ses_'; }, /manager/],
    [c => { c.projectID = '-leading-dash'; }, /projectID/],
    [c => { c.projectID = ''; }, /projectID/],
    [c => { c.projectID = 'a'.repeat(129); }, /projectID/],
    [c => { c.team.id = 'Bad-Slug'; }, /slug/],
    [c => { c.team.id = `t${'a'.repeat(32)}`; }, /slug/],
    [c => { c.team.id = 'constructor'; }, /slug/],
    [c => { c.workflow.id = 'prototype'; }, /slug/],
    [c => { c.outputs[0].stepID = 'UPPER'; }, /slug/],
    [c => { c.outputs[0].stepID = 'constructor'; }, /slug/],
    [c => { c.outputs[0].stepID = `s${'c'.repeat(32)}`; }, /slug/],
    [c => { c.team.revision = 0; }, /revision/],
    [c => { c.team.revision = -1; }, /revision/],
    [c => { c.team.revision = 1.5; }, /revision/],
    [c => { c.team.revision = '3'; }, /revision/],
    [c => { c.team.revision = 9007199254740992; }, /revision/],
    [c => { c.workflow.revision = null; }, /revision/],
    [c => { c.team.digest = 'A'.repeat(64); }, /digest/],
    [c => { c.team.digest = 'f'.repeat(63); }, /digest/],
    [c => { c.workflow.digest = 'z'.repeat(64); }, /digest/],
    [c => { c.outputs[0].reportSha256 = 123; }, /reportSha256/],
    [c => { c.outputs[0].fileSha256 = ''; }, /fileSha256/],
    [c => { c.outputs[0].fileSha256 = undefined; }, /fileSha256/],
    [c => { c.outputs[0].fileSha256 = 0; }, /fileSha256/],
    [c => { c.outputs[1].fileSha256 = true; }, /fileSha256/],
    [c => { c.outputs[0].generation = 0; }, /generation/],
    [c => { c.outputs[0].generation = 3; }, /generation/],
    [c => { c.outputs[0].generation = '1'; }, /generation/],
    [c => { c.outputs[0].generation = 1.5; }, /generation/],
    [c => { c.outputs[0].worker = 'workerA000000000001'; }, /worker/],
    [c => { c.outputs[0].worker = `ses_${'B'.repeat(129)}`; }, /worker/],
    [c => { c.outputs[0].assignmentID = `assign_${seededV4('x')}`; }, /assignmentID/],
    [c => { c.outputs[0].assignmentID = `ASG_${seededV4('x')}`; }, /assignmentID/],
    [c => { c.outputs[0].assignmentID = `asg_00000000-0000-0000-0000-000000000000`; }, /assignmentID/],
    [c => { c.outputs[0].attemptID = `attempt_${seededV4('x')}`; }, /attemptID/],
    [c => { c.outputs[0].attemptID = `att_${'A'.repeat(36)}`; }, /attemptID/],
    [c => { c.outputs[0].reportID = `rpt_${seededV4('x').toUpperCase()}`; }, /reportID/],
    [c => { c.outputs[0].reportID = `rpt-${seededV4('x')}`; }, /reportID/],
  ];
  for (const [change, pattern] of cases) {
    assert.throws(() => graphDecisionCandidateSha256(mutate(change)), pattern);
  }
});

test('duplicate steps, assignments or attempts are refused, not merged', () => {
  assert.throws(() => graphDecisionCandidateSha256(mutate(c => {
    c.outputs[2].stepID = c.outputs[0].stepID;
  })), /stepID/);
  assert.throws(() => graphDecisionCandidateSha256(mutate(c => {
    c.outputs[2].attemptID = c.outputs[0].attemptID;
  })), /attemptID/);
  assert.throws(() => graphDecisionCandidateSha256(mutate(c => {
    c.outputs[2].assignmentID = c.outputs[0].assignmentID;
  })), /assignmentID/);
});

test('the input candidate is never mutated or aliased', () => {
  const before = clone(BASE);
  const frozen = BASE;
  const freezeAll = value => {
    if (value && typeof value === 'object') {
      Object.freeze(value);
      for (const key of Reflect.ownKeys(value)) freezeAll(value[key]);
    }
    return value;
  };
  freezeAll(frozen);
  const digest = graphDecisionCandidateSha256(frozen);
  assert.equal(digest, FROZEN_BASE_DIGEST);
  assert.deepEqual(JSON.parse(JSON.stringify(frozen)), before);
});

test('the digest pins exactly what the detached receipt seam verifies', () => {
  const pinned = generateKeyPairSync('ed25519');
  const digest = graphDecisionCandidateSha256(BASE);
  const payload = {
    version: 1,
    purpose: DECISION_PURPOSE,
    decisionID: randomUUID(),
    runID: BASE.runID,
    packageSha256: newHex('package-seed'),
    mailboxIdentity: { dev: '2049', ino: '17605477609832341002' },
    candidateSha256: digest,
    decision: 'accept',
    decidedAt: NOW - 3_600_000,
  };
  const signature = signBytes(null, Buffer.from(JSON.stringify(payload), 'utf8'),
    pinned.privateKey).toString('base64url');
  const receiptBytes = Buffer.from(JSON.stringify({ payload, signature }), 'utf8');
  const expected = {
    runID: payload.runID,
    packageSha256: payload.packageSha256,
    mailboxIdentity: { ...payload.mailboxIdentity },
    candidateSha256: digest,
  };
  const verified = verifyDecisionReceipt(receiptBytes, { publicKey: pinned.publicKey, expected, now: NOW });
  assert.equal(verified.decision, 'accept');
  assert.equal(verified.candidateSha256, digest);
  assert.equal(verified.runID, BASE.runID);

  // A receipt signed for different candidate bytes cannot approve this
  // candidate: the digest is recomputed from the trusted projection, so a
  // stale or substituted output set is a mismatch, not an approval.
  const otherPayload = { ...payload, candidateSha256: newHex('other-candidate') };
  const otherSignature = signBytes(null, Buffer.from(JSON.stringify(otherPayload), 'utf8'),
    pinned.privateKey).toString('base64url');
  const otherReceipt = Buffer.from(
    JSON.stringify({ payload: otherPayload, signature: otherSignature }), 'utf8');
  assert.throws(() => verifyDecisionReceipt(otherReceipt,
    { publicKey: pinned.publicKey, expected, now: NOW }), /candidateSha256 does not match/);

  // A changed candidate content invalidates the very same receipt: the pin
  // moves with the recomputed digest, never with the stored signature.
  const changed = mutate(c => { c.outputs[1].reportSha256 = newHex('changed-report'); });
  const changedDigest = graphDecisionCandidateSha256(changed);
  assert.notEqual(changedDigest, digest);
  assert.throws(() => verifyDecisionReceipt(receiptBytes, {
    publicKey: pinned.publicKey,
    expected: { ...expected, candidateSha256: changedDigest },
    now: NOW,
  }), /candidateSha256 does not match/);
});

test('a realistic four-step graph candidate digests deterministically', () => {
  const four = {
    runID: BASE.runID,
    manager: 'ses_managerReal000000001',
    projectID: 'project-2026.decision',
    team: { id: 'crew-review-team', revision: 12, digest: newHex('crew-team') },
    workflow: { id: 'four-step-graph', revision: 5, digest: newHex('four-graph') },
    outputs: [
      {
        stepID: 'produce-a', generation: 1, worker: 'ses_producerA0000000001',
        assignmentID: `asg_${seededV4('fa')}`, attemptID: `att_${seededV4('ta')}`,
        reportID: `rpt_${seededV4('ra')}`, reportSha256: newHex('oa'),
        fileSha256: null,
      },
      {
        stepID: 'produce-b', generation: 1, worker: 'ses_producerB0000000002',
        assignmentID: `asg_${seededV4('fb')}`, attemptID: `att_${seededV4('tb')}`,
        reportID: `rpt_${seededV4('rb')}`, reportSha256: newHex('ob'),
        fileSha256: newHex('fb-file'),
      },
      {
        stepID: 'review', generation: 1, worker: 'ses_reviewer000000000003',
        assignmentID: `asg_${seededV4('fc')}`, attemptID: `att_${seededV4('tc')}`,
        reportID: `rpt_${seededV4('rc')}`, reportSha256: newHex('oc'),
        fileSha256: null,
      },
      {
        stepID: 'final-assembly', generation: 2, worker: 'ses_assembler00000004',
        assignmentID: `asg_${seededV4('fd')}`, attemptID: `att_${seededV4('td')}`,
        reportID: `rpt_${seededV4('rd')}`, reportSha256: newHex('od'),
        fileSha256: newHex('fd-file'),
      },
    ],
  };
  const digest = graphDecisionCandidateSha256(four);
  assert.equal(digest, independentDigest(four));
  const reorderedProducers = clone(four);
  [reorderedProducers.outputs[0], reorderedProducers.outputs[1]] =
    [reorderedProducers.outputs[1], reorderedProducers.outputs[0]];
  assert.notEqual(graphDecisionCandidateSha256(reorderedProducers), digest);
});
