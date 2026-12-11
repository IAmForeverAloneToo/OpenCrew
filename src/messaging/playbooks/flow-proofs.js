// Pure flow-dependency proofs for Session Crew playbook steps (checkpoint 6).
//
// This module is a disjoint proof lane, not a controller. It owns no storage,
// registers no tools, and performs no IO: no database, path, provider, live
// session, evidence or config access. Everything it needs arrives as plain
// values and everything it returns is derived deterministically from them.
//
// captureDependencyProof turns one trusted assignment run lookup into a frozen
// proof of an exact confirmed/admitted current assignment attempt that applied
// a nonempty submitted worker report. The only accepted source is the trusted
// lookup callback supplied by host adapter code (the private run lookup shape
// of assignments.js: assignmentID, attemptID, currentAttemptID, status,
// workState, admissionState, optional submission {reportID, text, createdAt}).
// It is invoked with the exact native worker session ID, so only the run
// owner's own state can become a proof; caller-selected report bodies, grants
// or roles are never accepted, so a raw user grant cannot become a proof.
//
// frameDependencyText renders captured proofs into one deterministic outbound
// string. It preserves every source text losslessly between structurally
// delimited anchors, records the exact assignment/attempt/report IDs and the
// text hash, rejects self-review by the exact same native worker ID, closes
// malformed or duplicate step inputs, and generates a framing delimiter that
// is provably absent from all source texts. The aggregate is bounded by an
// exact documented limit below the existing outbound mail cap; nothing is
// ever truncated or silently omitted — oversized input is rejected whole.
//
// Hashes detect content differences and anchor exact bytes; they do not
// establish authenticity, completion or a legal chain of custody.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';
import { quotedPeerBody } from '../peer-text.js';

const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const STEP_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const LEDGER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;

const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);

const CAPTURE_KEYS = ['stepID', 'worker', 'lookup'];
const LOOKUP_KEYS = [
  'assignmentID', 'attemptID', 'currentAttemptID', 'status', 'workState',
  'admissionState', 'updatedAt', 'submission',
];
const SUBMISSION_KEYS = ['reportID', 'text', 'createdAt'];
const PROOF_KEYS = ['stepID', 'worker', 'assignmentID', 'attemptID', 'reportID', 'sha256', 'text'];
const FRAME_OPTION_KEYS = ['reviewer'];

// Only a run whose assignment mail was admitted and whose current attempt
// applied a submitted report proves a completed dependency step. These mirror
// the eligibility statuses of the trusted run submission path.
const RUN_PROOF_STATUSES = ['submitted', 'accepted', 'reviewed'];

// The workflow contract caps step dependencies at 47 (definitions.js
// MAX_DEPENDENCIES); a wider proof set is malformed input, not a bigger frame.
const MAX_PROOFS = 47;

// Exact aggregate bound: 48 KiB = 49,152 UTF-8 bytes. Any frame within it has
// at most 49,152 characters, conservatively below the existing 100,000
// character outbound mail cap (server.js MAX_TEXT_CHARS). Oversized
// aggregates are rejected whole, never truncated.
const MAX_FRAME_BYTES = 48 * 1024;
const MAX_REPORT_CHARS = 100_000;

// The delimiter search iterates at most this many candidates before failing
// closed. Under the aggregate byte bound a proof set can embed far fewer
// candidates than this, so exhaustion means malformed input, not bad luck.
const DELIMITER_ITERATIONS = 4096;

function controlError(message, code) {
  const error = new ManagerControlError(message);
  if (code) error.code = code;
  return error;
}

function invalid(message) {
  return controlError(message, 'FLOW_PROOF_INVALID_INPUT');
}

function overflow() {
  return controlError(`the dependency text exceeds the ${MAX_FRAME_BYTES}-byte aggregate limit; nothing was truncated or omitted.`, 'FLOW_PROOF_TOO_LARGE');
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Accepts only enumerable plain data properties with no extra keys, so
// accessors, proxies, symbols and injected fields (for example a raw user
// grant) can never smuggle data through a trusted shape.
function readPlainRecord(value, allowed, label) {
  if (!isPlainObject(value)) throw invalid(`${label} must be a plain object.`);
  const out = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') throw invalid(`${label} must not contain symbol properties.`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) throw invalid(`${label} has an unreadable property.`);
    if (descriptor.get || descriptor.set || !Object.hasOwn(descriptor, 'value')) {
      throw invalid(`${label}.${key} must be plain data, not an accessor.`);
    }
    if (!descriptor.enumerable) throw invalid(`${label}.${key} must be an enumerable plain data property.`);
    if (!allowed.includes(key)) throw invalid(`${label} has unsupported property "${key}".`);
    out[key] = descriptor.value;
  }
  return out;
}

function requireKeys(record, required, label) {
  for (const key of required) {
    if (!Object.hasOwn(record, key)) throw invalid(`${label} is missing required property "${key}".`);
  }
}

function readStepID(value, label) {
  if (typeof value !== 'string' || RESERVED_IDS.has(value) || !STEP_ID.test(value)) {
    throw invalid(`${label} must be a lowercase playbook step identifier matching /^[a-z][a-z0-9_-]{0,31}$/ and must not be reserved.`);
  }
  return value;
}

function readWorkerID(value, label) {
  if (typeof value !== 'string' || value.length > 128 || !SESSION_ID.test(value)) {
    throw invalid(`${label} must be an exact full native worker session ID beginning with ses_.`);
  }
  return value;
}

// Ledger identifiers have one exact shape (assignments.js newId), so a value
// that does not match it cannot be provenance from the trusted assignment
// store, no matter who supplied it.
function readLedgerID(value, prefix, label) {
  if (typeof value !== 'string' || !value.startsWith(`${prefix}_`) || !LEDGER_ID.test(value.slice(prefix.length + 1))) {
    throw invalid(`${label} must be an exact ${prefix}_ ledger identifier from the trusted assignment store.`);
  }
  return value;
}

function assertWellFormedUnicode(value, label) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw invalid(`${label} contains a lone UTF-16 surrogate.`);
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw invalid(`${label} contains a lone UTF-16 surrogate.`);
    }
  }
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function readProofArray(value) {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw invalid('proofs must be a plain array.');
  }
  if (value.length > MAX_PROOFS) {
    throw invalid(`proofs must contain at most ${MAX_PROOFS} entries, one per workflow step dependency.`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') throw invalid('proofs must not contain symbol properties.');
    if (key !== 'length') {
      if (!/^(?:0|[1-9][0-9]*)$/.test(key)) throw invalid('proofs must not contain named properties.');
      const index = Number(key);
      if (!Number.isSafeInteger(index) || index < 0 || index >= value.length) {
        throw invalid('proofs has an invalid array index.');
      }
    }
  }
  const out = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) throw invalid('proofs must not contain array holes.');
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
      throw invalid(`proofs[${index}] must be an enumerable plain data entry.`);
    }
    out.push(descriptor.value);
  }
  return out;
}

function readProof(entry, index) {
  const label = `proofs[${index}]`;
  const proof = readPlainRecord(entry, PROOF_KEYS, label);
  requireKeys(proof, PROOF_KEYS, label);
  const stepID = readStepID(proof.stepID, `${label} "stepID"`);
  const worker = readWorkerID(proof.worker, `${label} "worker"`);
  const assignmentID = readLedgerID(proof.assignmentID, 'asg', `${label} "assignmentID"`);
  const attemptID = readLedgerID(proof.attemptID, 'att', `${label} "attemptID"`);
  const reportID = readLedgerID(proof.reportID, 'rpt', `${label} "reportID"`);
  if (typeof proof.sha256 !== 'string' || !DIGEST.test(proof.sha256)) {
    throw invalid(`${label} "sha256" must be a lowercase 64-character hex digest.`);
  }
  if (typeof proof.text !== 'string' || proof.text.length === 0) {
    throw invalid(`${label} "text" must be a nonempty string.`);
  }
  if (proof.text.length > MAX_FRAME_BYTES) throw overflow();
  assertWellFormedUnicode(proof.text, `${label} "text"`);
  if (proof.sha256 !== sha256Text(proof.text)) {
    throw invalid(`${label} "sha256" does not hash its own "text"; the textual anchor is untruthful.`);
  }
  return { stepID, worker, assignmentID, attemptID, reportID, sha256: proof.sha256, text: proof.text };
}

export function captureDependencyProof(input) {
  const request = readPlainRecord(input, CAPTURE_KEYS, 'captureDependencyProof input');
  requireKeys(request, CAPTURE_KEYS, 'captureDependencyProof input');
  const stepID = readStepID(request.stepID, '"stepID"');
  const worker = readWorkerID(request.worker, '"worker"');
  if (typeof request.lookup !== 'function') {
    throw invalid('"lookup" must be the trusted run lookup function; no proof was captured.');
  }

  // The trusted lookup is invoked with the exact native worker session ID, so
  // only the run owner's own state can become a proof. A lookup throw is a
  // provenance failure and propagates unchanged; it never becomes null.
  const state = request.lookup(worker);
  if (state === null || state === undefined) return null;

  const run = readPlainRecord(state, LOOKUP_KEYS, 'run lookup result');
  requireKeys(run, ['assignmentID', 'attemptID', 'currentAttemptID', 'status', 'workState', 'admissionState'], 'run lookup result');
  const assignmentID = readLedgerID(run.assignmentID, 'asg', 'run lookup "assignmentID"');
  const attemptID = readLedgerID(run.attemptID, 'att', 'run lookup "attemptID"');
  const currentAttemptID = readLedgerID(run.currentAttemptID, 'att', 'run lookup "currentAttemptID"');
  if (typeof run.status !== 'string' || run.status.length === 0) {
    throw invalid('run lookup "status" must be a nonempty string.');
  }
  if (typeof run.workState !== 'string' || run.workState.length === 0) {
    throw invalid('run lookup "workState" must be a nonempty string.');
  }
  if (typeof run.admissionState !== 'string' || run.admissionState.length === 0) {
    throw invalid('run lookup "admissionState" must be a nonempty string.');
  }
  if (run.updatedAt !== undefined && (typeof run.updatedAt !== 'number' || !Number.isSafeInteger(run.updatedAt))) {
    throw invalid('run lookup "updatedAt" must be a safe integer timestamp.');
  }

  // Eligibility, not malformedness: a run that does not currently prove a
  // completed dependency step yields null, never an error and never a partial
  // proof. Stale attempts, unadmitted assignment mail, unsubmitted work and
  // assignment statuses outside the submission family all fail here.
  if (attemptID !== currentAttemptID) return null;
  if (!RUN_PROOF_STATUSES.includes(run.status)) return null;
  if (run.workState !== 'submitted') return null;
  if (run.admissionState !== 'admitted') return null;
  if (run.submission === undefined || run.submission === null) return null;

  const submission = readPlainRecord(run.submission, SUBMISSION_KEYS, 'run submission');
  requireKeys(submission, SUBMISSION_KEYS, 'run submission');
  const reportID = readLedgerID(submission.reportID, 'rpt', 'run submission "reportID"');
  if (typeof submission.createdAt !== 'number' || !Number.isSafeInteger(submission.createdAt)) {
    throw invalid('run submission "createdAt" must be a safe integer timestamp.');
  }
  if (typeof submission.text !== 'string') {
    throw invalid('run submission "text" must be a string.');
  }
  if (submission.text.length > MAX_REPORT_CHARS) throw invalid('run submission exceeds the tracked report size limit.');
  assertWellFormedUnicode(submission.text, 'run submission "text"');
  if (submission.text.length === 0) return null;

  // The report body is preserved byte-for-byte, including anything that
  // merely looks like framing markup; only eligibility is judged here.
  return Object.freeze({
    stepID,
    worker,
    assignmentID,
    attemptID,
    reportID,
    sha256: sha256Text(submission.text),
    text: submission.text,
  });
}

export function frameDependencyText(proofs, options = {}) {
  const optionRecord = readPlainRecord(options, FRAME_OPTION_KEYS, 'frameDependencyText options');
  const reviewer = optionRecord.reviewer;
  if (reviewer !== undefined) readWorkerID(reviewer, '"reviewer"');

  const list = readProofArray(proofs);
  const verified = [];
  const seenSteps = new Set();
  let sourceBytes = 0;
  for (const [index, entry] of list.entries()) {
    const proof = readProof(entry, index);
    sourceBytes += Buffer.byteLength(proof.text, 'utf8');
    if (sourceBytes > MAX_FRAME_BYTES) throw overflow();
    if (seenSteps.has(proof.stepID)) {
      throw controlError(
        `step ${proof.stepID} appears more than once in the proof set; each dependency step must be proven exactly once.`,
        'FLOW_PROOF_DUPLICATE_STEP',
      );
    }
    seenSteps.add(proof.stepID);
    // Self-review is rejected by exact native worker ID only. This pure lane
    // cannot resolve aliases: the trusted caller must supply the reviewer's
    // exact native worker session ID, never a caller-selected name or role.
    if (reviewer !== undefined && reviewer === proof.worker) {
      throw controlError(
        `the reviewer is the exact same native worker as step ${proof.stepID}; a worker cannot review its own dependency proof.`,
        'FLOW_PROOF_SELF_REVIEW',
      );
    }
    verified.push(proof);
  }

  // The framing delimiter is derived from the exact proof set and then
  // verified absent from every source text. Only the free-form report texts
  // can contain the delimiter characters: every other framed component
  // (step IDs, worker IDs, ledger IDs, digests, reviewer) matches a
  // restrictive identifier pattern that excludes "<" and ">".
  const seedSource = verified
    .map(p => `${p.stepID}\u0000${p.worker}\u0000${p.assignmentID}\u0000${p.attemptID}\u0000${p.reportID}\u0000${p.sha256}\u0000${Buffer.byteLength(p.text, 'utf8')}\u0000${p.text}\u0000`)
    .join('');
  const seed = sha256Text(seedSource);
  let delimiter = null;
  for (let attempt = 0; attempt < DELIMITER_ITERATIONS; attempt += 1) {
    const candidate = `<<<session-crew-flow-proof:${seed}:${attempt}>>>`;
    if (!verified.some(p => p.text.includes(candidate))) {
      delimiter = candidate;
      break;
    }
  }
  if (delimiter === null) {
    throw controlError(
      'no framing delimiter was absent from all source texts; nothing was framed, truncated or omitted.',
      'FLOW_PROOF_NO_DELIMITER',
    );
  }

  const lines = [];
  lines.push(`${delimiter} session-crew flow-proof v1`);
  lines.push(`${delimiter} entries: ${verified.length}`);
  if (reviewer !== undefined) lines.push(`${delimiter} reviewer: ${reviewer}`);
  for (const [index, proof] of verified.entries()) {
    lines.push(`${delimiter} entry ${index + 1} of ${verified.length}`);
    lines.push(`step: ${proof.stepID}`);
    lines.push(`worker: ${proof.worker}`);
    lines.push(`assignment: ${proof.assignmentID}`);
    lines.push(`attempt: ${proof.attemptID}`);
    lines.push(`report: ${proof.reportID}`);
    lines.push(`sha256: ${proof.sha256}`);
    // Tracked mail neutralizes header-like peer lines. When that would change
    // bytes in a source, send a JSON string literal instead of raw text. A
    // recipient decodes it losslessly; the hash always covers the original.
    const encode = quotedPeerBody(proof.text) !== proof.text;
    if (encode) lines.push('text encoding: json-string');
    lines.push(`${delimiter} text begin ${proof.sha256}`);
    lines.push(encode ? JSON.stringify(proof.text).replace(/[\u2028\u2029]/g, c => c === '\u2028' ? '\\u2028' : '\\u2029') : proof.text);
    lines.push(`${delimiter} text end ${proof.sha256}`);
  }
  lines.push(`${delimiter} end entries: ${verified.length}`);
  const frame = lines.join('\n');

  const bytes = Buffer.byteLength(frame, 'utf8');
  if (bytes > MAX_FRAME_BYTES) {
    throw controlError(
      `the framed dependency proofs are ${bytes} UTF-8 bytes, over the exact ${MAX_FRAME_BYTES}-byte aggregate limit (below the existing outbound mail cap); nothing was truncated or silently omitted.`,
      'FLOW_PROOF_TOO_LARGE',
    );
  }
  if (quotedPeerBody(frame) !== frame) throw invalid('Tracked mail would alter a dependency frame; nothing was dispatched.');
  return frame;
}
