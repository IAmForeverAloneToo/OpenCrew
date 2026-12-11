// OpenCrew graph decision candidate digest: a pure, source-only helper
// for the checkpoint 8b.2 optional operator witness. It recomputes the
// domain-separated SHA-256 of the exact read-only candidate projection that
// the graph controller's decisionCandidate() exposes for a ready run
// (./graph-runs.js). The trusted witness lane pins this digest into the
// detached receipt seam's expected.candidateSha256 (./decision-receipt.js);
// a receipt can never substitute its own candidate bytes, because the digest
// is recomputed here from the trusted scoped readiness projection and never
// taken from receipt, tool or RPC input.
//
// The function is strictly pure and synchronous: no IO, no database, no
// clock, no signer, no host paths, no configuration and no key material. It
// validates the exact 8b.1 candidate shape and re-emits it in an explicit
// canonical field order, preserving the projection's existing topological
// output order (the outputs array is never sorted). The canonical bytes are
// preceded by the fixed domain label and a single NUL separator byte to
// separate it from other hashing purposes. A candidate
// carrying identical values in a different JavaScript property insertion
// order hashes to the exact same digest; any value change, or any change to
// the output order, changes the digest.
//
// Anything that is not plain own data is refused: no proxies, no accessor or
// non-enumerable properties, no symbol keys, no functions, no unknown,
// missing or duplicated fields, no shared mutable references to the input.
import { createHash } from 'node:crypto';
import { types } from 'node:util';

// Frozen signing domain from before the OpenCrew rename: existing receipts are
// signed over it, so it must not change.
export const GRAPH_DECISION_CANDIDATE_DOMAIN = 'session-crew/graph-decision-candidate-v1';
export const MAX_DECISION_CANDIDATE_OUTPUTS = 48;
export const MAX_DECISION_CANDIDATE_JSON_BYTES = 32 * 1024;

// Canonical v4 UUIDs exactly as the graph controller and the assignment
// adapter generate them (node:crypto randomUUID), mirroring the strict v4
// pin the detached receipt seam applies to runID.
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RUN_ID = new RegExp(`^pbgraph_${UUID_V4.source.slice(1)}`);
const ASSIGNMENT_ID = new RegExp(`^asg_${UUID_V4.source.slice(1)}`);
const ATTEMPT_ID = new RegExp(`^att_${UUID_V4.source.slice(1)}`);
const REPORT_ID = new RegExp(`^rpt_${UUID_V4.source.slice(1)}`);
const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SLUG = /^[a-z][a-z0-9_-]{0,31}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
// Exactly the projection the graph controller emits: generation 1 for an
// original claim, REPLACEMENT_GENERATION (2) for its one explicit successor.
const GENERATIONS = new Set([1, 2]);

// Fixed contract order of the candidate fields, mirroring the frozen 8b.1
// decisionCandidate() projection.
const ROOT_FIELDS = ['runID', 'manager', 'projectID', 'team', 'workflow', 'outputs'];
const TEAM_FIELDS = ['id', 'revision', 'digest'];
const OUTPUT_FIELDS = [
  'stepID', 'generation', 'worker', 'assignmentID', 'attemptID', 'reportID',
  'reportSha256', 'fileSha256',
];

const isString = value => typeof value === 'string';
const isPlainRecord = value => {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

// Own string keys only, every one an enumerable plain data property: no
// symbols, no accessors, nothing hidden or non-enumerable.
function plainKeys(value, label) {
  const keys = Reflect.ownKeys(value);
  if (!keys.every(key => isString(key))) {
    throw new Error(`${label} must not carry symbol properties.`);
  }
  if (!keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
  })) {
    throw new Error(`${label} must carry only enumerable plain data fields, no accessors.`);
  }
  return keys;
}

// Validates that a record carries exactly the expected contract fields and
// returns their values in that fixed order.
function readFields(value, expected, label) {
  if (!isPlainRecord(value)) throw new Error(`${label} must be a plain record.`);
  const keys = plainKeys(value, label);
  const unknown = keys.filter(key => !expected.includes(key));
  if (unknown.length > 0) {
    throw new Error(`${label} carries unknown field(s): ${unknown.join(', ')}.`);
  }
  const missing = expected.filter(field => !keys.includes(field));
  if (missing.length > 0) {
    throw new Error(`${label} is missing field(s): ${missing.join(', ')}.`);
  }
  return expected.map(field => value[field]);
}

function slugField(value, label) {
  if (!isString(value) || value.length > 32 || RESERVED_IDS.has(value) || !SLUG.test(value)) {
    throw new Error(`${label} must be a lowercase step/definition slug.`);
  }
  return value;
}

function digestField(value, label) {
  if (!isString(value) || !SHA256_HEX.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256 hex digest.`);
  }
  return value;
}

function revisionField(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a safe integer of at least 1.`);
  }
  return value;
}

function pinnedRecord(input, fields, label) {
  const values = readFields(input, fields, label);
  const [id, revision, digest] = values;
  return Object.freeze({
    id: slugField(id, `${label} id`),
    revision: revisionField(revision, `${label} revision`),
    digest: digestField(digest, `${label} digest`),
  });
}

// Strictly validates the exact 8b.1 ready-candidate shape and returns a
// fresh frozen record in the canonical contract field order. The input is
// never mutated or aliased; every value is copied or re-validated.
function normalizeCandidate(input) {
  const root = readFields(input, ROOT_FIELDS, 'Candidate');
  const [runID, manager, projectID, team, workflow, outputs] = root;
  if (!isString(runID) || !RUN_ID.test(runID)) {
    throw new Error('Candidate runID must match pbgraph_[uuid v4].');
  }
  if (!isString(manager) || !SESSION_ID.test(manager)) {
    throw new Error('Candidate manager must be a native session ID (ses_...).');
  }
  if (!isString(projectID) || !PROJECT_ID.test(projectID)) {
    throw new Error('Candidate projectID must be a native project ID.');
  }
  if (types.isProxy(outputs) || !Array.isArray(outputs) || outputs.length < 1 ||
      outputs.length > MAX_DECISION_CANDIDATE_OUTPUTS) {
    throw new Error(`Candidate outputs must be an array of 1 to ${MAX_DECISION_CANDIDATE_OUTPUTS} plain records.`);
  }
  if (Object.getPrototypeOf(outputs) !== Array.prototype) throw new Error('Candidate outputs must be a plain array.');
  const extraArrayKeys = Reflect.ownKeys(outputs).filter(key => key !== 'length' &&
    !(isString(key) && /^(?:0|[1-9][0-9]*)$/.test(key) && Number(key) < outputs.length));
  if (extraArrayKeys.length > 0) {
    throw new Error('Candidate outputs must not carry extra properties.');
  }
  const seenSteps = new Set();
  const seenAssignments = new Set();
  const seenAttempts = new Set();
  const normalizedOutputs = Array.from({ length: outputs.length }, (_, index) => {
    const slot = Object.getOwnPropertyDescriptor(outputs, index);
    if (!slot?.enumerable || !Object.hasOwn(slot,'value')) throw new Error('Candidate outputs must be dense own data.');
    const output = slot.value;
    const label = `Candidate output ${index + 1}`;
    const values = readFields(output, OUTPUT_FIELDS, label);
    const [stepID, generation, worker, assignmentID, attemptID, reportID, reportSha256, fileSha256] = values;
    slugField(stepID, `${label} stepID`);
    if (!GENERATIONS.has(generation)) {
      throw new Error(`${label} generation must be exactly 1 or 2.`);
    }
    if (!isString(worker) || !SESSION_ID.test(worker)) {
      throw new Error(`${label} worker must be a native session ID (ses_...).`);
    }
    if (!isString(assignmentID) || !ASSIGNMENT_ID.test(assignmentID)) {
      throw new Error(`${label} assignmentID must match asg_[uuid v4].`);
    }
    if (!isString(attemptID) || !ATTEMPT_ID.test(attemptID)) {
      throw new Error(`${label} attemptID must match att_[uuid v4].`);
    }
    if (!isString(reportID) || !REPORT_ID.test(reportID)) {
      throw new Error(`${label} reportID must match rpt_[uuid v4].`);
    }
    digestField(reportSha256, `${label} reportSha256`);
    if (fileSha256 !== null && (!isString(fileSha256) || !SHA256_HEX.test(fileSha256))) {
      throw new Error(`${label} fileSha256 must be a lowercase SHA-256 hex digest or null.`);
    }
    // The graph never repeats a step, a ledger assignment or a ledger attempt
    // across effective outputs; anything else is corruption, not a candidate.
    if (seenSteps.has(stepID)) {
      throw new Error(`${label} repeats stepID "${stepID}".`);
    }
    if (seenAssignments.has(assignmentID)) {
      throw new Error(`${label} repeats assignmentID "${assignmentID}".`);
    }
    if (seenAttempts.has(attemptID)) {
      throw new Error(`${label} repeats attemptID "${attemptID}".`);
    }
    seenSteps.add(stepID);
    seenAssignments.add(assignmentID);
    seenAttempts.add(attemptID);
    return {
      stepID,
      generation,
      worker,
      assignmentID,
      attemptID,
      reportID,
      reportSha256,
      fileSha256,
    };
  });
  return {
    runID,
    manager,
    projectID,
    team: pinnedRecord(team, TEAM_FIELDS, 'Candidate team'),
    workflow: pinnedRecord(workflow, TEAM_FIELDS, 'Candidate workflow'),
    outputs: normalizedOutputs,
  };
}

// Computes the domain-separated canonical SHA-256 digest of a ready graph
// decision candidate: the exact 8b.1 projection in explicit field order with
// its existing topological output order preserved. Throws on any deviation
// from the strict shape, on unknown/duplicate fields, on proxies, accessors
// or non-own data, and past the bounded output count or canonical JSON byte
// size. Fails closed; never repairs, truncates or sorts.
export function graphDecisionCandidateSha256(candidate) {
  const normalized = normalizeCandidate(candidate);
  const canonical = JSON.stringify(normalized);
  const bytes = Buffer.byteLength(canonical, 'utf8');
  if (bytes > MAX_DECISION_CANDIDATE_JSON_BYTES) {
    throw new Error(`Candidate canonical JSON exceeds MAX_DECISION_CANDIDATE_JSON_BYTES (${MAX_DECISION_CANDIDATE_JSON_BYTES}).`);
  }
  return createHash('sha256')
    .update(GRAPH_DECISION_CANDIDATE_DOMAIN, 'utf8')
    .update('\0', 'utf8')
    .update(canonical, 'utf8')
    .digest('hex');
}
