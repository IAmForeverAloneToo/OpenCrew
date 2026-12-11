// Scoped playbook graph run controller for Session Crew (checkpoints 6-7).
//
// This module is a source library only. It owns the persisted immutable
// multi-step plan snapshot, the exact role/worker bindings and one durable
// dispatch claim per step for a prepared bounded text graph. It does not
// register tools, resolve live host identities itself, or grant any authority.
// The host adapter injects a trusted `resolveScope(call)`, an existing
// database, the scoped playbook library, the existing assignment adapter and
// optionally a trusted manager-side idempotency namespace fence shared with
// the accepted one-step controller. The shared exact text-proof/framing seam
// is the accepted ./flow-proofs.js exports by default; the trusted stage
// assembly may inject the same interface explicitly.
//
// Prepare pins exact team/workflow revisions, enumerates the exact unique
// role bindings and stores bounded immutable run metadata only; it is allowed
// while the run mode is paused and never creates an assignment, outbox row,
// mail or claim. Explicit advance is the only dispatch path and releases at
// most one deterministic eligible step per call: a step is eligible only when
// every direct dependency exposes an exact currently admitted applied report
// through the existing assignment adapter (includeSubmission). The first
// durable claim per step is a frozen proposal and a recovery point: a later
// advance only reconciles it by exact reserved-key lookup and never
// resubmits, flagging attention when the receipt is missing.
//
// Checkpoint 7 adds one explicit replacement per graph step: replace()
// records an append-only replacement intent (the exact original closed
// current attempt, the original and replacement workers, the reason and an
// immutable generation) only after the exact closed, previously admitted
// original was verified through the assignment adapter, no transitive
// descendant step was claimed and the effective reviewer/producer separation
// still holds for the new binding. Preparing the replacement sends nothing;
// only a later explicit advance dispatches the replacement generation under
// its own reserved key, while every original claim, row, event and outbox
// entry is preserved unchanged. An exact original/worker/reason replay is
// read-only; any conflicting replacement is refused. Closing or replacing is
// bookkeeping only: the original session was not stopped, and late reports
// on the closed original attempt stay historical, never a dependency proof.
//
// The DDL checks and immutability triggers defend against ordinary application
// writes and accidental schema drift. They are not a security boundary against
// a privileged database process that can drop or redefine schema.
//
// Checkpoint 8b adds decisionCandidate(): a read-only, keyless decision
// handoff. The manager names one exact run and, after the trusted scope
// check, the whole readiness evaluation (run row, effective replacement
// generations, every effective claim/receipt, the applied reports and the
// immutable file snapshots, revalidated through the same proof seam and
// cache advance uses) runs inside one owned SQLite BEGIN DEFERRED snapshot.
// A candidate is exposed only when every effective step exposes a currently
// admitted applied report whose full declared ancestry is still current:
// anything missing, unadmitted, stale, late or replaced reads 'not_ready',
// and stored drift refuses outright. The projection is metadata only, never
// a claim of approval; no write, no dispatch, and no change to the existing
// read/advance behavior or packet bytes.
//
// Checkpoint 8a adds optional trusted immutable file snapshots for file-output
// steps. The stage injects the trusted file store (./file-proofs.js); without
// it, file-output plans are refused and no file bytes are read or stored.
// uploadFile() is worker-only for the exact effective worker of the step's
// current generation on an exact admitted current attempt in picked_up or
// submitted state; readFile() is manager-only for the exact current admitted
// file attempt. A file body is never an approval: downstream work releases
// only from both the exact uploaded snapshot and the separate applied
// nonempty tracked report, and a missing snapshot blocks rather than
// downgrading a dependency to text.
import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';
import { captureDependencyProof, frameDependencyText } from './flow-proofs.js';
import { frameFileProofs } from './file-proofs.js';

const RUNS_TABLE = 'crew_playbook_graph_runs';
const DISPATCH_TABLE = 'crew_playbook_graph_run_dispatch';
const REPLACEMENTS_TABLE = 'crew_playbook_graph_run_replacements';
const TRIGGER_UPDATE = 'crew_playbook_graph_runs_immutable_update';
const TRIGGER_DELETE = 'crew_playbook_graph_runs_immutable_delete';
const REPLACEMENTS_TRIGGER_UPDATE = 'crew_playbook_graph_run_replacements_immutable_update';
const REPLACEMENTS_TRIGGER_DELETE = 'crew_playbook_graph_run_replacements_immutable_delete';

const MAX_IDEMPOTENCY_KEY_CHARS = 120;
const MAX_BRIEF_BYTES = 10_000;
const MAX_INSTRUCTION_BYTES = 8 * 1024;
const MAX_RUN_ID_CHARS = 64;
const MAX_PLAN_JSON_BYTES = 96 * 1024;
const MAX_STEPS = 48;
const MAX_DEPENDENCIES = 47;
const MAX_BINDINGS = 64;
const MAX_LABEL_CHARS = 4096;
// Mirrors the assignment adapter's own text bound, so a composed step body can
// never be accepted here and refused by submit for size.
const MAX_TASK_TEXT_CHARS = 100_000;
// Mirrors the immutable file store's per-snapshot bound; the trusted store
// enforces its own catalog and this is the controller-side mirror.
const MAX_FILE_BYTES = 16 * 1024;
const CLAIM_LEASE_MS = 30_000;
const MAX_ATTEMPT_ID_CHARS = 128;
const MAX_REASON_BYTES = 2000;
// One explicitly prepared replacement per graph step: the original claim keeps
// the plain logical step ID and `run_<run>:<step>` reserved key; its replacement
// generation uses a physical step ID suffix and reserved key that no valid
// logical slug (and therefore no original claim key) can collide with.
const REPLACEMENT_GENERATION = 2;
const GENERATION_SUFFIX = '#g2';

const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const SLUG = /^[a-z][a-z0-9_-]{0,31}$/;
const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const RUN_ID = /^pbgraph_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STEP_KINDS = new Set(['work', 'review']);

const PREPARE_KEYS = ['team', 'workflow', 'workers', 'idempotency_key', 'brief'];
const RUN_ACTION_KEYS = ['run_id'];
const REPLACE_KEYS = ['run_id', 'step_id', 'attempt_id', 'worker', 'reason'];
const STEP_KEYS = ['id', 'role', 'kind', 'instructions', 'dependsOn', 'output'];
const OUTPUT_KEYS = ['kind', 'label'];
const BINDING_KEYS = ['role', 'worker'];
const PROOF_KEYS = ['stepID', 'worker', 'assignmentID', 'attemptID', 'reportID', 'sha256', 'text'];
const SUBMISSION_KEYS = ['reportID', 'text', 'createdAt'];
const UPLOAD_FILE_KEYS = ['run_id', 'step_id', 'attempt_id', 'content_base64'];
const READ_FILE_KEYS = ['run_id', 'step_id', 'attempt_id'];
const FILE_ENTRY_KEYS = [
  'runID', 'stepID', 'generation', 'assignmentID', 'attemptID', 'worker',
  'label', 'bytes', 'sha256', 'contentBase64',
];

// The shared exact text-proof/framing seam defaults to the accepted
// ./flow-proofs.js exports; the trusted stage assembly may inject the same
// interface explicitly for stage wiring or scoped tests.
const DEFAULT_FLOW_PROOFS = Object.freeze({ captureDependencyProof, frameDependencyText });

// The shared exact file framing seam (the ./file-proofs.js export) is the
// default; the trusted stage assembly may inject the same interface.
const DEFAULT_FILE_PROOFS = Object.freeze({ frameFileProofs });

const RUNS_TABLE_DDL = `
  CREATE TABLE main.${RUNS_TABLE} (
    id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    project_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    team_id TEXT NOT NULL,
    team_revision INTEGER NOT NULL,
    team_digest TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    workflow_revision INTEGER NOT NULL,
    workflow_digest TEXT NOT NULL,
    plan_json TEXT NOT NULL,
    brief TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (id),
    UNIQUE (manager_session, project_id, idempotency_key)
  )
`;
const EXPECTED_RUNS_TABLE_DDL = `
  CREATE TABLE ${RUNS_TABLE} (
    id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    project_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    team_id TEXT NOT NULL,
    team_revision INTEGER NOT NULL,
    team_digest TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    workflow_revision INTEGER NOT NULL,
    workflow_digest TEXT NOT NULL,
    plan_json TEXT NOT NULL,
    brief TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (id),
    UNIQUE (manager_session, project_id, idempotency_key)
  )
`;
const DISPATCH_TABLE_DDL = `
  CREATE TABLE main.${DISPATCH_TABLE} (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    claim_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,
    body TEXT NOT NULL,
    body_sha256 TEXT NOT NULL,
    assignment_id TEXT,
    attempt_id TEXT,
    work_state TEXT,
    admission_state TEXT,
    last_error TEXT,
    lease_until INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, step_id)
  )
`;
const EXPECTED_DISPATCH_TABLE_DDL = `
  CREATE TABLE ${DISPATCH_TABLE} (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    claim_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,
    body TEXT NOT NULL,
    body_sha256 TEXT NOT NULL,
    assignment_id TEXT,
    attempt_id TEXT,
    work_state TEXT,
    admission_state TEXT,
    last_error TEXT,
    lease_until INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, step_id)
  )
`;
const TRIGGER_UPDATE_DDL = `
  CREATE TRIGGER main.${TRIGGER_UPDATE}
  BEFORE UPDATE ON main.${RUNS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook graph runs are immutable');
  END
`;
const TRIGGER_DELETE_DDL = `
  CREATE TRIGGER main.${TRIGGER_DELETE}
  BEFORE DELETE ON main.${RUNS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook graph runs are immutable');
  END
`;
const REPLACEMENTS_TABLE_DDL = `
  CREATE TABLE main.${REPLACEMENTS_TABLE} (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    original_claim_key TEXT NOT NULL,
    original_attempt_id TEXT NOT NULL,
    original_worker TEXT NOT NULL,
    replacement_worker TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, step_id)
  )
`;
const EXPECTED_REPLACEMENTS_TABLE_DDL = `
  CREATE TABLE ${REPLACEMENTS_TABLE} (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    original_claim_key TEXT NOT NULL,
    original_attempt_id TEXT NOT NULL,
    original_worker TEXT NOT NULL,
    replacement_worker TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, step_id)
  )
`;
const REPLACEMENTS_TRIGGER_UPDATE_DDL = `
  CREATE TRIGGER main.${REPLACEMENTS_TRIGGER_UPDATE}
  BEFORE UPDATE ON main.${REPLACEMENTS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook graph run replacements are append-only');
  END
`;
const REPLACEMENTS_TRIGGER_DELETE_DDL = `
  CREATE TRIGGER main.${REPLACEMENTS_TRIGGER_DELETE}
  BEFORE DELETE ON main.${REPLACEMENTS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook graph run replacements are append-only');
  END
`;
const EXPECTED_REPLACEMENTS_TRIGGER_UPDATE_DDL = `
  CREATE TRIGGER ${REPLACEMENTS_TRIGGER_UPDATE}
  BEFORE UPDATE ON main.${REPLACEMENTS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook graph run replacements are append-only');
  END
`;
const EXPECTED_REPLACEMENTS_TRIGGER_DELETE_DDL = `
  CREATE TRIGGER ${REPLACEMENTS_TRIGGER_DELETE}
  BEFORE DELETE ON main.${REPLACEMENTS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook graph run replacements are append-only');
  END
`;
const EXPECTED_TRIGGER_UPDATE_DDL = `
  CREATE TRIGGER ${TRIGGER_UPDATE}
  BEFORE UPDATE ON main.${RUNS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook graph runs are immutable');
  END
`;
const EXPECTED_TRIGGER_DELETE_DDL = `
  CREATE TRIGGER ${TRIGGER_DELETE}
  BEFORE DELETE ON main.${RUNS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook graph runs are immutable');
  END
`;

const EXPECTED_RUNS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'idempotency_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'payload_hash', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'team_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'team_revision', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'team_digest', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'workflow_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'workflow_revision', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'workflow_digest', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'plan_json', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'brief', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_DISPATCH_COLUMNS = Object.freeze([
  Object.freeze({ name: 'run_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'step_id', type: 'TEXT', notnull: 1, pk: 2 }),
  Object.freeze({ name: 'claim_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'state', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'body', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'body_sha256', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'assignment_id', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'attempt_id', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'work_state', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'admission_state', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'last_error', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'lease_until', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'updated_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_REPLACEMENTS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'run_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'step_id', type: 'TEXT', notnull: 1, pk: 2 }),
  Object.freeze({ name: 'generation', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'original_claim_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'original_attempt_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'original_worker', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'replacement_worker', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'reason', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);

function controlError(message, code) {
  const error = new ManagerControlError(message);
  if (code) error.code = code;
  return error;
}

function invalid(message) {
  return controlError(message, 'PLAYBOOK_GRAPH_INVALID_INPUT');
}

function notFound() {
  return controlError(
    'No playbook graph run with that exact run ID belongs to this manager; no run state was returned or changed.',
    'PLAYBOOK_GRAPH_NOT_FOUND',
  );
}

function idempotencyConflict() {
  return controlError(
    'That idempotency key was already used with a different playbook graph run payload; no new run was prepared.',
    'PLAYBOOK_GRAPH_IDEMPOTENCY_CONFLICT',
  );
}

function variantConflict() {
  return controlError(
    'That idempotency key was already used by a different playbook run variant in this manager and project scope; the key cannot transition between the one-step and graph controllers and no graph run was prepared.',
    'PLAYBOOK_GRAPH_IDEMPOTENCY_CONFLICT',
  );
}

function drift() {
  return controlError(
    'The stored playbook graph run failed integrity validation; no repair was attempted and no work was dispatched.',
    'PLAYBOOK_GRAPH_STORED_DRIFT',
  );
}

function unsupportedPlan(detail) {
  return controlError(
    `This graph slice runs only bounded text-output steps with dependencies between exactly bound team roles${detail ? `: ${detail}` : ''}. No run was prepared.`,
    'PLAYBOOK_GRAPH_UNSUPPORTED_PLAN',
  );
}

function unknownRevision() {
  return controlError(
    'The pinned team or workflow revision was not found in this manager and project scope; no run was prepared.',
    'PLAYBOOK_GRAPH_UNKNOWN_REVISION',
  );
}

function schemaError(detail) {
  return controlError(
    `Session Crew playbook graph run storage is missing, partial or malformed${detail ? `: ${detail}` : ''}. Explicit initialization in a trusted stage is required; no repair was attempted.`,
    'PLAYBOOK_GRAPH_SCHEMA_INVALID',
  );
}

function scopeUnverified(dispatching) {
  return controlError(
    `The trusted host scope did not match the ${dispatching ? 'stored playbook graph run project; no work was dispatched' : 'stored playbook graph run project; no run state was returned'}.`,
    'PLAYBOOK_GRAPH_SCOPE_UNVERIFIED',
  );
}

function proofInvalid(detail) {
  return controlError(
    `A dependency proof returned through the shared text-proof seam is invalid${detail ? `: ${detail}` : ''}; it did not qualify and nothing was dispatched.`,
    'PLAYBOOK_GRAPH_PROOF_INVALID',
  );
}

function payloadTooLarge() {
  return controlError(
    `The composed step task exceeds the bounded text limit of ${MAX_TASK_TEXT_CHARS} characters; nothing was truncated, substituted or dispatched.`,
    'PLAYBOOK_GRAPH_PAYLOAD_TOO_LARGE',
  );
}

function replacementRefused(detail) {
  return controlError(
    `The playbook graph step replacement was refused${detail ? `: ${detail}` : ''}. No replacement intent was recorded, no claim was changed and no message was sent.`,
    'PLAYBOOK_GRAPH_REPLACEMENT_REFUSED',
  );
}

function replacementConflict() {
  return controlError(
    'That playbook graph step already has a recorded replacement with different details; the existing intent was preserved unchanged and no second replacement was recorded.',
    'PLAYBOOK_GRAPH_REPLACEMENT_CONFLICT',
  );
}

function fileUnavailable(action) {
  return controlError(
    `This playbook graph controller has no trusted file store; the file ${action} was refused and no file bytes were read or stored.`,
    'PLAYBOOK_GRAPH_FILE_UNAVAILABLE',
  );
}

function fileRefused(detail) {
  return controlError(
    `The playbook graph file request was refused${detail ? `: ${detail}` : ''}. No file bytes were stored or returned.`,
    'PLAYBOOK_GRAPH_FILE_REFUSED',
  );
}

function fileConflict() {
  return controlError(
    'That file attempt already stores different immutable bytes; the original snapshot was preserved unchanged and nothing was overwritten.',
    'PLAYBOOK_GRAPH_FILE_CONFLICT',
  );
}

function fileNotFound() {
  return controlError(
    'No file snapshot exists for the exact current admitted attempt of that playbook graph file step; no file bytes were returned.',
    'PLAYBOOK_GRAPH_FILE_NOT_FOUND',
  );
}

function fileCorrupt(detail) {
  return controlError(
    `A file snapshot returned through the trusted file store is invalid${detail ? `: ${detail}` : ''}. It did not qualify and nothing was dispatched, stored or returned.`,
    'PLAYBOOK_GRAPH_FILE_CORRUPT',
  );
}

function fileScopeUnverified() {
  return controlError(
    'The trusted host scope did not match the stored playbook graph run project for this file request; no file bytes were stored or returned.',
    'PLAYBOOK_GRAPH_FILE_SCOPE_UNVERIFIED',
  );
}

// Deterministic original-order topological selection, the same algorithm the
// definitions compiler uses, so an independently recomputed order must match
// the compiled plan order exactly.
function topologicalOrder(steps) {
  const byID = new Map(steps.map(step => [step.id, step]));
  const emitted = new Set();
  const order = [];
  while (order.length < steps.length) {
    let selected = null;
    for (const step of steps) {
      if (emitted.has(step.id)) continue;
      let ready = true;
      for (const dependency of step.dependsOn) {
        if (!byID.has(dependency)) throw invalid(`step "${step.id}" depends on missing step "${dependency}".`);
        if (!emitted.has(dependency)) { ready = false; break; }
      }
      if (ready) { selected = step; break; }
    }
    if (!selected) {
      const remaining = steps.filter(step => !emitted.has(step.id)).map(step => step.id);
      throw invalid(`the plan dependencies contain a cycle among: ${remaining.join(', ')}.`);
    }
    emitted.add(selected.id);
    order.push(selected.id);
  }
  return order;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readRecord(value, allowed, label) {
  if (types.isProxy(value)) throw invalid(`${label} must not be a Proxy object.`);
  if (!isPlainObject(value)) throw invalid(`${label} must be a plain object.`);
  const out = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') throw invalid(`${label} must not contain symbol properties.`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) throw invalid(`${label} has an unreadable property.`);
    if (descriptor.get || descriptor.set) throw invalid(`${label}.${key} must be plain data, not an accessor.`);
    if (!descriptor.enumerable) throw invalid(`${label}.${key} must be an enumerable plain data property.`);
    if (!allowed.includes(key)) throw invalid(`${label} has unsupported property "${key}".`);
    out[key] = descriptor.value;
  }
  return out;
}

function assertUnicode(value, label) {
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

function readSlug(value, label) {
  if (typeof value !== 'string' || value.length > 32 || RESERVED_IDS.has(value) || !SLUG.test(value)) {
    throw invalid(`${label} must be a lowercase identifier matching /^[a-z][a-z0-9_-]{0,31}$/ and must not be reserved.`);
  }
  return value;
}

function readRevision(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalid(`${label} must be a positive safe integer.`);
  }
  return value;
}

function readSessionIDValue(value, label) {
  if (typeof value !== 'string' || value.length > 128 || !SESSION_ID.test(value)) {
    throw invalid(`${label} must be an exact full session ID beginning with ses_.`);
  }
  return value;
}

function readCallSessionID(call) {
  if (call === null || typeof call !== 'object' || types.isProxy(call) || Array.isArray(call)) {
    throw invalid('The trusted host call is missing.');
  }
  const sessionID = call.sessionID;
  if (typeof sessionID !== 'string' || !SESSION_ID.test(sessionID)) {
    throw invalid('The trusted host call does not contain an exact manager session ID.');
  }
  return sessionID;
}

function readIdempotencyKey(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalid('"idempotency_key" must be a non-empty string.');
  }
  const key = value.trim();
  if (key.length > MAX_IDEMPOTENCY_KEY_CHARS) {
    throw invalid(`"idempotency_key" must be at most ${MAX_IDEMPOTENCY_KEY_CHARS} characters.`);
  }
  return key;
}

// The brief is manager text stored byte-preserved: it is never trimmed or
// truncated, only bounded and checked for valid Unicode.
function readBrief(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid('"brief" must be a non-empty string.');
  }
  if (value.length > MAX_BRIEF_BYTES || Buffer.byteLength(value, 'utf8') > MAX_BRIEF_BYTES) {
    throw invalid(`"brief" must be at most ${MAX_BRIEF_BYTES} UTF-8 bytes; nothing was truncated or written.`);
  }
  assertUnicode(value, 'brief');
  return value;
}

function readRunIDValue(value) {
  if (typeof value !== 'string' || value.length > MAX_RUN_ID_CHARS || !RUN_ID.test(value)) {
    throw invalid('"run_id" must be the exact playbook graph run ID returned by prepare.');
  }
  return value;
}

function readAttemptIDValue(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ATTEMPT_ID_CHARS) {
    throw invalid('"attempt_id" must be the exact original assignment attempt ID.');
  }
  return value;
}

// The replacement reason is manager text stored byte-preserved: it is never
// trimmed or truncated, only bounded and checked for valid Unicode.
function readReason(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid('"reason" must be a non-empty string.');
  }
  if (value.length > MAX_REASON_BYTES || Buffer.byteLength(value, 'utf8') > MAX_REASON_BYTES) {
    throw invalid(`"reason" must be at most ${MAX_REASON_BYTES} UTF-8 bytes; nothing was truncated or written.`);
  }
  assertUnicode(value, 'reason');
  return value;
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Bytes(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function runRowByExactID(db, runID) {
  return db.prepare(`SELECT * FROM main.${RUNS_TABLE} WHERE id=?`).get(runID) ?? null;
}

function readFileAttemptIDValue(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ATTEMPT_ID_CHARS) {
    throw invalid('"attempt_id" must be the exact current tracked assignment attempt ID.');
  }
  return value;
}

// The file bytes arrive as canonical padded standard base64 only; no other
// encoding, path or name is accepted, and nothing is ever truncated. The
// canonical empty string is the valid zero-byte file, matching the store.
function readContentBase64(value) {
  if (typeof value !== 'string') {
    throw invalid('"content_base64" must be a canonical standard base64 string.');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) {
    throw invalid('"content_base64" must be canonical padded standard base64; no other encoding is accepted.');
  }
  if (bytes.byteLength > MAX_FILE_BYTES) {
    throw invalid(`"content_base64" must decode to at most ${MAX_FILE_BYTES} bytes; nothing was truncated or stored.`);
  }
  return value;
}

function snapshotUploadFile(input) {
  const record = readRecord(input, UPLOAD_FILE_KEYS, 'uploadFile');
  for (const key of UPLOAD_FILE_KEYS) {
    if (!Object.hasOwn(record, key)) throw invalid(`uploadFile.${key} is required.`);
  }
  return Object.freeze({
    runID: readRunIDValue(record.run_id),
    stepID: readSlug(record.step_id, 'uploadFile.step_id'),
    attemptID: readFileAttemptIDValue(record.attempt_id),
    contentBase64: readContentBase64(record.content_base64),
  });
}

function snapshotReadFile(input) {
  const record = readRecord(input, READ_FILE_KEYS, 'readFile');
  for (const key of READ_FILE_KEYS) {
    if (!Object.hasOwn(record, key)) throw invalid(`readFile.${key} is required.`);
  }
  return Object.freeze({
    runID: readRunIDValue(record.run_id),
    stepID: readSlug(record.step_id, 'readFile.step_id'),
    attemptID: readFileAttemptIDValue(record.attempt_id),
  });
}

// Cross-check a file snapshot entry returned through the trusted store. A
// corrupted returned shape never qualifies: it is an explicit refusal, not a
// silent skip. The digest and length are recomputed from the exact bytes.
function verifyFileEntry(entry, expected, label, fail) {
  let shape;
  try {
    if (!isPlainObject(entry)) throw new Error('is not a plain object');
    shape = readRecord(entry, FILE_ENTRY_KEYS, 'file snapshot entry');
  } catch (error) {
    throw fail(error?.message ?? String(error));
  }
  for (const key of FILE_ENTRY_KEYS) {
    if (!Object.hasOwn(shape, key)) throw fail(`is missing "${key}"`);
  }
  if (shape.runID !== expected.runID || shape.stepID !== expected.stepID ||
      shape.generation !== expected.generation || shape.assignmentID !== expected.assignmentID ||
      shape.attemptID !== expected.attemptID || shape.worker !== expected.worker) {
    throw fail('carries a different exact source tuple');
  }
  if (shape.label !== label) throw fail('carries a different pinned output label');
  if (!Number.isSafeInteger(shape.bytes) || shape.bytes < 0 || shape.bytes > MAX_FILE_BYTES) {
    throw fail('carries an invalid byte length');
  }
  if (typeof shape.sha256 !== 'string' || !DIGEST.test(shape.sha256)) throw fail('carries a malformed sha256');
  if (typeof shape.contentBase64 !== 'string' || shape.contentBase64.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) {
    throw fail('carries missing or oversized base64 bytes');
  }
  const bytes = Buffer.from(shape.contentBase64, 'base64');
  if (bytes.byteLength !== shape.bytes || bytes.toString('base64') !== shape.contentBase64 ||
      sha256Bytes(bytes) !== shape.sha256) {
    throw fail('bytes, length and digest do not match');
  }
  return Object.freeze({ ...shape });
}

function newRunID() {
  return `pbgraph_${randomUUID()}`;
}

function claimKeyFor(runID, stepID) {
  return `run_${runID}:${stepID}`;
}

function claimKeyForGeneration(runID, stepID, generation) {
  return generation === 1 ? claimKeyFor(runID, stepID) : `run_${runID}:${stepID}${GENERATION_SUFFIX}`;
}

function physicalStepIDFor(stepID, generation) {
  return generation === 1 ? stepID : `${stepID}${GENERATION_SUFFIX}`;
}

function normalizeDDL(sql) {
  return String(sql ?? '').replace(/\s+/g, ' ').trim();
}

function beginOwned(db, mode) {
  try {
    db.exec(`BEGIN ${mode}`);
    return true;
  } catch (error) {
    if (/cannot start a transaction within a transaction/i.test(String(error?.message ?? error))) {
      throw controlError(
        'Session Crew playbook graph run storage cannot start its own transaction inside another open transaction; no state was changed.',
        'PLAYBOOK_GRAPH_TRANSACTION_OPEN',
      );
    }
    throw error;
  }
}

function rollback(db) {
  try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
}

function transaction(db, work) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    const result = work();
    db.exec('COMMIT');
    owned = false;
    return result;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

function isUniqueViolation(error) {
  return /UNIQUE|PRIMARY KEY|constraint failed/i.test(String(error?.message ?? error));
}

function assertColumns(db, table, expected) {
  const columns = db.prepare(`PRAGMA main.table_info(${table})`).all();
  if (!Array.isArray(columns) || columns.length !== expected.length) {
    throw schemaError(`unexpected column count on ${table}`);
  }
  for (const [index, column] of expected.entries()) {
    const actual = columns[index];
    if (actual?.name !== column.name ||
        String(actual?.type ?? '').toUpperCase() !== column.type ||
        Number(actual?.notnull) !== column.notnull ||
        Number(actual?.pk) !== column.pk ||
        actual?.dflt_value !== null) {
      throw schemaError(`column ${index + 1} on ${table} does not match`);
    }
  }
}

function assertSchema(db) {
  const runsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(RUNS_TABLE);
  if (!runsTable) {
    throw controlError(
      'Session Crew playbook graph run storage is not initialized in this mailbox. Initialize it explicitly in a trusted stage.',
      'PLAYBOOK_GRAPH_NOT_INITIALIZED',
    );
  }
  if (runsTable.type !== 'table') throw schemaError('the reserved graph runs name is not a table');
  if (normalizeDDL(runsTable.sql) !== normalizeDDL(EXPECTED_RUNS_TABLE_DDL)) {
    throw schemaError('graph runs table DDL does not match the owned definition');
  }
  assertColumns(db, RUNS_TABLE, EXPECTED_RUNS_COLUMNS);

  const dispatchTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(DISPATCH_TABLE);
  if (!dispatchTable || dispatchTable.type !== 'table') throw schemaError('the graph dispatch table is missing');
  if (normalizeDDL(dispatchTable.sql) !== normalizeDDL(EXPECTED_DISPATCH_TABLE_DDL)) {
    throw schemaError('graph dispatch table DDL does not match the owned definition');
  }
  assertColumns(db, DISPATCH_TABLE, EXPECTED_DISPATCH_COLUMNS);

  const triggers = db.prepare(
    `SELECT name, sql FROM main.sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name`
  ).all(RUNS_TABLE);
  if (!Array.isArray(triggers) || triggers.length !== 2) {
    throw schemaError('graph run immutability triggers are missing or unexpected');
  }
  const expectedTriggers = new Map([
    [TRIGGER_UPDATE, EXPECTED_TRIGGER_UPDATE_DDL],
    [TRIGGER_DELETE, EXPECTED_TRIGGER_DELETE_DDL],
  ]);
  for (const trigger of triggers) {
    const expected = expectedTriggers.get(trigger.name);
    if (!expected || normalizeDDL(trigger.sql) !== normalizeDDL(expected)) {
      throw schemaError('graph run immutability trigger DDL does not match the owned definition');
    }
    expectedTriggers.delete(trigger.name);
  }
  if (expectedTriggers.size !== 0) throw schemaError('graph run immutability triggers are missing');

  const dispatchTriggers = db.prepare(
    `SELECT name FROM main.sqlite_master WHERE type='trigger' AND tbl_name=?`
  ).all(DISPATCH_TABLE);
  if (!Array.isArray(dispatchTriggers) || dispatchTriggers.length !== 0) {
    throw schemaError('the graph dispatch table must not carry triggers');
  }

  const replacementsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(REPLACEMENTS_TABLE);
  if (!replacementsTable || replacementsTable.type !== 'table') throw schemaError('the graph replacement table is missing');
  if (normalizeDDL(replacementsTable.sql) !== normalizeDDL(EXPECTED_REPLACEMENTS_TABLE_DDL)) {
    throw schemaError('graph replacement table DDL does not match the owned definition');
  }
  assertColumns(db, REPLACEMENTS_TABLE, EXPECTED_REPLACEMENTS_COLUMNS);

  const replacementTriggers = db.prepare(
    `SELECT name, sql FROM main.sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name`
  ).all(REPLACEMENTS_TABLE);
  if (!Array.isArray(replacementTriggers) || replacementTriggers.length !== 2) {
    throw schemaError('graph replacement append-only triggers are missing or unexpected');
  }
  const expectedReplacementTriggers = new Map([
    [REPLACEMENTS_TRIGGER_UPDATE, EXPECTED_REPLACEMENTS_TRIGGER_UPDATE_DDL],
    [REPLACEMENTS_TRIGGER_DELETE, EXPECTED_REPLACEMENTS_TRIGGER_DELETE_DDL],
  ]);
  for (const trigger of replacementTriggers) {
    const expected = expectedReplacementTriggers.get(trigger.name);
    if (!expected || normalizeDDL(trigger.sql) !== normalizeDDL(expected)) {
      throw schemaError('graph replacement append-only trigger DDL does not match the owned definition');
    }
    expectedReplacementTriggers.delete(trigger.name);
  }
  if (expectedReplacementTriggers.size !== 0) throw schemaError('graph replacement append-only triggers are missing');
}

function initializeSchema(db) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    if (!db.prepare(`SELECT 1 FROM main.sqlite_master WHERE name=?`).get(RUNS_TABLE)) {
      db.exec(RUNS_TABLE_DDL);
      db.exec(TRIGGER_UPDATE_DDL);
      db.exec(TRIGGER_DELETE_DDL);
    }
    if (!db.prepare(`SELECT 1 FROM main.sqlite_master WHERE name=?`).get(DISPATCH_TABLE)) {
      db.exec(DISPATCH_TABLE_DDL);
    }
    if (!db.prepare(`SELECT 1 FROM main.sqlite_master WHERE name=?`).get(REPLACEMENTS_TABLE)) {
      db.exec(REPLACEMENTS_TABLE_DDL);
      db.exec(REPLACEMENTS_TRIGGER_UPDATE_DDL);
      db.exec(REPLACEMENTS_TRIGGER_DELETE_DDL);
    }
    assertSchema(db);
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

function runRowById(db, manager, runID) {
  return db.prepare(
    `SELECT * FROM main.${RUNS_TABLE} WHERE id=? AND manager_session=?`
  ).get(runID, manager) ?? null;
}

function runRowByIdempotency(db, manager, projectID, key) {
  return db.prepare(
    `SELECT * FROM main.${RUNS_TABLE} WHERE manager_session=? AND project_id=? AND idempotency_key=?`
  ).get(manager, projectID, key) ?? null;
}

function dispatchRows(db, runID) {
  const rows = db.prepare(
    `SELECT * FROM main.${DISPATCH_TABLE} WHERE run_id=? ORDER BY created_at ASC, rowid ASC`
  ).all(runID);
  return Array.isArray(rows) ? rows : [];
}

function dispatchRowForStep(db, runID, stepID) {
  return db.prepare(
    `SELECT * FROM main.${DISPATCH_TABLE} WHERE run_id=? AND step_id=?`
  ).get(runID, stepID) ?? null;
}

function dispatchRowByKey(db, claimKey) {
  return db.prepare(`SELECT * FROM main.${DISPATCH_TABLE} WHERE claim_key=?`).get(claimKey) ?? null;
}

function replacementRowsFor(db, runID) {
  const rows = db.prepare(
    `SELECT * FROM main.${REPLACEMENTS_TABLE} WHERE run_id=? ORDER BY created_at ASC, rowid ASC`
  ).all(runID);
  return Array.isArray(rows) ? rows : [];
}

// Verified per-run replacement intents. The relation is additive and
// append-only: every row must reference the exact unchanged generation-1
// claim and role-bound worker of a known step, or the stored run state is
// drift; nothing is repaired.
function loadReplacements(db, row, validated) {
  const replacements = new Map();
  for (const raw of replacementRowsFor(db, row.id)) {
    if (!raw || raw.run_id !== row.id || typeof raw.step_id !== 'string' ||
        !validated.byID.has(raw.step_id) || raw.generation !== REPLACEMENT_GENERATION) {
      throw drift();
    }
    const step = validated.byID.get(raw.step_id);
    const expectedKey = claimKeyFor(row.id, raw.step_id);
    if (raw.original_claim_key !== expectedKey ||
        typeof raw.original_attempt_id !== 'string' || raw.original_attempt_id.length === 0 ||
        raw.original_attempt_id.length > MAX_ATTEMPT_ID_CHARS ||
        raw.original_worker !== validated.roleBound.get(step.role) ||
        typeof raw.replacement_worker !== 'string' || !SESSION_ID.test(raw.replacement_worker) ||
        raw.replacement_worker === raw.original_worker ||
        typeof raw.reason !== 'string' || raw.reason.length === 0 ||
        Buffer.byteLength(raw.reason, 'utf8') > MAX_REASON_BYTES ||
        !Number.isSafeInteger(raw.created_at) || raw.created_at < 0) {
      throw drift();
    }
    const original = dispatchRowForStep(db, row.id, raw.step_id);
    if (!original || original.claim_key !== expectedKey) throw drift();
    if (replacements.has(raw.step_id)) throw drift();
    replacements.set(raw.step_id, Object.freeze({
      stepID: raw.step_id,
      generation: REPLACEMENT_GENERATION,
      originalClaimKey: raw.original_claim_key,
      originalAttemptID: raw.original_attempt_id,
      originalWorker: raw.original_worker,
      replacementWorker: raw.replacement_worker,
      reason: raw.reason,
      createdAt: raw.created_at,
    }));
  }
  return replacements;
}

// Resolve every persisted dispatch row, including replacement-generation rows,
// to its logical step and its exact generation worker. A physical generation
// row without an exact recorded replacement intent, or a claim key that does
// not match its generation, is drift; nothing is repaired. The effective claim
// of a step is its replacement generation once a replacement intent exists.
function scanDispatchRows(db, row, validated, replacements) {
  const entries = [];
  for (const claim of dispatchRows(db, row.id)) {
    const physical = claim.step_id;
    let stepID = physical;
    let generation = 1;
    if (typeof physical === 'string' && physical.endsWith(GENERATION_SUFFIX)) {
      stepID = physical.slice(0, -GENERATION_SUFFIX.length);
      generation = REPLACEMENT_GENERATION;
    }
    const step = validated.byID.get(stepID);
    if (!step) throw drift();
    let worker;
    if (generation === 1) {
      if (claim.claim_key !== claimKeyFor(row.id, stepID)) throw drift();
      worker = validated.roleBound.get(step.role);
    } else {
      const replacement = replacements.get(stepID);
      if (!replacement || claim.claim_key !== claimKeyForGeneration(row.id, stepID, generation)) throw drift();
      worker = replacement.replacementWorker;
    }
    entries.push(Object.freeze({ claim, step, stepID, generation, worker }));
  }
  const effective = new Map();
  for (const entry of entries) {
    const replacement = replacements.get(entry.stepID);
    if ((replacement ? REPLACEMENT_GENERATION : 1) === entry.generation) effective.set(entry.stepID, entry);
  }
  return Object.freeze({ entries: Object.freeze(entries), effective });
}

// The effective current worker of a step: its replacement worker once an
// explicit replacement intent exists, otherwise the immutable role binding.
function effectiveWorkerFor(validated, replacements, stepID) {
  const replacement = replacements.get(stepID);
  if (replacement) return replacement.replacementWorker;
  const step = validated.byID.get(stepID);
  return validated.roleBound.get(step.role);
}

// All steps that transitively depend on the given step in the validated plan.
function transitiveDescendants(validated, stepID) {
  const descendants = new Set();
  let frontier = [stepID];
  while (frontier.length > 0) {
    const current = frontier.pop();
    for (const step of validated.steps) {
      if (!step.dependsOn.includes(current) || descendants.has(step.id)) continue;
      descendants.add(step.id);
      frontier.push(step.id);
    }
  }
  return descendants;
}

// The effective current reviewer of every review step must remain distinct from
// the effective worker of each direct producer, including replacements and
// role aliases; a candidate binding that would alias them is refused.
function assertEffectiveSeparation(validated, replacements, candidateStepID, candidateWorker) {
  const workerOf = stepID => stepID === candidateStepID
    ? candidateWorker
    : effectiveWorkerFor(validated, replacements, stepID);
  for (const step of validated.steps) {
    if (step.kind !== 'review') continue;
    const reviewer = workerOf(step.id);
    for (const dependency of step.dependsOn) {
      if (workerOf(dependency) === reviewer) {
        throw replacementRefused(
          `worker ${candidateWorker} for step "${candidateStepID}" would alias the reviewer of review step "${step.id}" to the direct producer of dependency "${dependency}"`,
        );
      }
    }
  }
}

function snapshotPlanRef(value, label) {
  const ref = readRecord(value, ['id', 'revision'], label);
  if (!Object.hasOwn(ref, 'id')) throw invalid(`${label}.id is required.`);
  if (!Object.hasOwn(ref, 'revision')) throw invalid(`${label}.revision is required.`);
  return Object.freeze({
    id: readSlug(ref.id, `${label}.id`),
    revision: readRevision(ref.revision, `${label}.revision`),
  });
}

function snapshotWorkers(value, label = 'prepare.workers') {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw invalid(`${label} must be a plain array.`);
  }
  if (value.length < 1 || value.length > MAX_BINDINGS) {
    throw invalid(`${label} must contain between 1 and ${MAX_BINDINGS} role bindings.`);
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length > value.length + 1) {
    throw invalid(`${label} must not carry named properties or symbol properties.`);
  }
  if (ownKeys.some(key => typeof key === 'symbol')) {
    throw invalid(`${label} must not contain symbol properties.`);
  }
  const entries = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) throw invalid(`${label} must not contain array holes.`);
    const entryLabel = `${label}[${index}]`;
    const entry = readRecord(value[index], BINDING_KEYS, entryLabel);
    if (!Object.hasOwn(entry, 'role')) throw invalid(`${entryLabel}.role is required.`);
    if (!Object.hasOwn(entry, 'worker')) throw invalid(`${entryLabel}.worker is required.`);
    entries.push(Object.freeze({
      role: readSlug(entry.role, `${entryLabel}.role`),
      worker: readSessionIDValue(entry.worker, `${entryLabel}.worker`),
    }));
  }
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.role)) {
      throw invalid(`${label} binds role "${entry.role}" more than once; each role must have exactly one binding.`);
    }
    seen.add(entry.role);
  }
  return Object.freeze(entries);
}

function snapshotPrepare(input) {
  const record = readRecord(input, PREPARE_KEYS, 'prepare');
  for (const key of PREPARE_KEYS) {
    if (!Object.hasOwn(record, key)) throw invalid(`prepare.${key} is required.`);
  }
  return Object.freeze({
    team: snapshotPlanRef(record.team, 'prepare.team'),
    workflow: snapshotPlanRef(record.workflow, 'prepare.workflow'),
    workers: snapshotWorkers(record.workers),
    idempotencyKey: readIdempotencyKey(record.idempotency_key),
    brief: readBrief(record.brief),
  });
}

function snapshotRunAction(input) {
  const record = readRecord(input, RUN_ACTION_KEYS, 'run action');
  if (!Object.hasOwn(record, 'run_id')) throw invalid('run_id is required.');
  return Object.freeze({ runID: readRunIDValue(record.run_id) });
}

function snapshotReplace(input) {
  const record = readRecord(input, REPLACE_KEYS, 'replace');
  for (const key of REPLACE_KEYS) {
    if (!Object.hasOwn(record, key)) throw invalid(`replace.${key} is required.`);
  }
  return Object.freeze({
    runID: readRunIDValue(record.run_id),
    stepID: readSlug(record.step_id, 'replace.step_id'),
    attemptID: readAttemptIDValue(record.attempt_id),
    worker: readSessionIDValue(record.worker, 'replace.worker'),
    reason: readReason(record.reason),
  });
}

async function resolveVerifiedScope(resolveScope, call, capturedSessionID) {
  const candidate = resolveScope(call);
  if (types.isProxy(candidate)) {
    throw controlError(
      'The trusted host scope could not be verified; no playbook graph run state was read or written.',
      'PLAYBOOK_GRAPH_SCOPE_UNVERIFIED',
    );
  }
  const resolved = types.isPromise(candidate) ? await candidate : candidate;
  if (types.isProxy(resolved)) {
    throw controlError(
      'The trusted host scope could not be verified; no playbook graph run state was read or written.',
      'PLAYBOOK_GRAPH_SCOPE_UNVERIFIED',
    );
  }
  let scope;
  try {
    scope = readRecord(resolved, ['manager', 'projectID'], 'resolved scope');
  } catch {
    throw controlError(
      'The trusted host scope could not be verified; no playbook graph run state was read or written.',
      'PLAYBOOK_GRAPH_SCOPE_UNVERIFIED',
    );
  }
  if (scope.manager !== capturedSessionID ||
      typeof scope.projectID !== 'string' || !PROJECT_ID.test(scope.projectID)) {
    throw controlError(
      'The trusted host scope did not match the captured manager session; no playbook graph run state was read or written.',
      'PLAYBOOK_GRAPH_SCOPE_UNVERIFIED',
    );
  }
  return Object.freeze({ manager: capturedSessionID, projectID: scope.projectID });
}

// Strict bounded text-graph plan validation. The same rules run on the pinned
// library plan at prepare time and on the stored plan snapshot on every read
// or advance, so any stored divergence is detected as drift. File-output steps
// are accepted only when the controller carries the trusted file store.
function validateGraphPlan(steps, bindings, filesEnabled = false) {
  if (types.isProxy(steps) || !Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS) {
    throw invalid(`the plan must contain between 1 and ${MAX_STEPS} steps.`);
  }
  const byID = new Map();
  for (const [index, step] of steps.entries()) {
    const stepLabel = `plan step ${index + 1}`;
    const record = readRecord(step, STEP_KEYS, stepLabel);
    for (const key of STEP_KEYS) {
      if (!Object.hasOwn(record, key)) throw invalid(`${stepLabel} is missing "${key}".`);
    }
    const id = readSlug(record.id, `${stepLabel}.id`);
    if (byID.has(id)) throw invalid(`plan step "${id}" is duplicated.`);
    const role = readSlug(record.role, `${stepLabel}.role`);
    if (typeof record.kind !== 'string' || !STEP_KINDS.has(record.kind)) {
      throw invalid(`${stepLabel} ("${id}") must have kind "work" or "review".`);
    }
    if (typeof record.instructions !== 'string' || record.instructions.length === 0 ||
        record.instructions.length > MAX_INSTRUCTION_BYTES ||
        Buffer.byteLength(record.instructions, 'utf8') > MAX_INSTRUCTION_BYTES) {
      throw invalid(`${stepLabel} ("${id}") instructions must be non-empty and at most ${MAX_INSTRUCTION_BYTES} UTF-8 bytes.`);
    }
    assertUnicode(record.instructions, `${stepLabel} instructions`);
    if (types.isProxy(record.dependsOn) || !Array.isArray(record.dependsOn) || record.dependsOn.length > MAX_DEPENDENCIES) {
      throw invalid(`${stepLabel} ("${id}") must declare a plain dependsOn array with at most ${MAX_DEPENDENCIES} entries.`);
    }
    const dependsOn = [];
    const seenDeps = new Set();
    for (const [depIndex, dependency] of record.dependsOn.entries()) {
      const dependencyID = readSlug(dependency, `${stepLabel} dependsOn entry ${depIndex + 1}`);
      if (seenDeps.has(dependencyID)) throw invalid(`${stepLabel} ("${id}") depends on step "${dependencyID}" more than once.`);
      if (dependencyID === id) throw invalid(`${stepLabel} ("${id}") must not depend on itself.`);
      seenDeps.add(dependencyID);
      dependsOn.push(dependencyID);
    }
    if (record.kind === 'review' && dependsOn.length === 0) {
      throw invalid(`${stepLabel} ("${id}") is a review and must depend on at least one step.`);
    }
    const output = readRecord(record.output, OUTPUT_KEYS, `${stepLabel} output`);
    for (const key of OUTPUT_KEYS) {
      if (!Object.hasOwn(output, key)) throw invalid(`${stepLabel} output is missing "${key}".`);
    }
    if (output.kind !== 'text' && !(output.kind === 'file' && filesEnabled)) {
      throw unsupportedPlan(`step "${id}" must declare ${filesEnabled ? 'text or file' : 'text'} output`);
    }
    if (typeof output.label !== 'string' || !output.label.trim() || output.label.length > MAX_LABEL_CHARS) {
      throw invalid(`${stepLabel} ("${id}") output label must be a non-empty string of at most ${MAX_LABEL_CHARS} characters.`);
    }
    byID.set(id, Object.freeze({
      id, role, kind: record.kind, instructions: record.instructions,
      dependsOn: Object.freeze(dependsOn),
      output: Object.freeze({ kind: output.kind, label: output.label }),
    }));
  }
  for (const step of byID.values()) {
    for (const dependency of step.dependsOn) {
      if (!byID.has(dependency)) throw invalid(`plan step "${step.id}" depends on missing step "${dependency}".`);
    }
  }
  let stepOrder;
  try {
    stepOrder = topologicalOrder([...byID.values()]);
  } catch (error) {
    if (error instanceof ManagerControlError) throw error;
    throw invalid(`the plan dependencies are not a valid DAG: ${error?.message ?? error}`);
  }

  if (types.isProxy(bindings) || !Array.isArray(bindings) || bindings.length < 1 || bindings.length > MAX_BINDINGS) {
    throw invalid('the plan role bindings must be a non-empty plain array.');
  }
  const roleBound = new Map();
  for (const [index, entry] of bindings.entries()) {
    const entryLabel = `plan binding ${index + 1}`;
    const record = readRecord(entry, BINDING_KEYS, entryLabel);
    for (const key of BINDING_KEYS) {
      if (!Object.hasOwn(record, key)) throw invalid(`${entryLabel} is missing "${key}".`);
    }
    const role = readSlug(record.role, `${entryLabel}.role`);
    const worker = readSessionIDValue(record.worker, `${entryLabel}.worker`);
    if (roleBound.has(role)) throw invalid(`role "${role}" is bound more than once.`);
    roleBound.set(role, worker);
  }
  const referenced = new Set([...byID.values()].map(step => step.role));
  const missing = [...referenced].filter(role => !roleBound.has(role));
  if (missing.length > 0) {
    throw invalid(`no worker is bound for the required workflow role(s): ${missing.sort().join(', ')}.`);
  }
  const extra = [...roleBound.keys()].filter(role => !referenced.has(role));
  if (extra.length > 0) {
    throw invalid(`role binding(s) not referenced by any workflow step: ${extra.sort().join(', ')}.`);
  }
  // A reviewer session must not be aliased to any direct producer, even
  // through a different work role; same-role self-review is the same refusal.
  for (const step of byID.values()) {
    if (step.kind !== 'review') continue;
    const reviewer = roleBound.get(step.role);
    for (const dependency of step.dependsOn) {
      const producer = byID.get(dependency);
      if (producer && roleBound.get(producer.role) === reviewer) {
        throw invalid(
          `review step "${step.id}" cannot be reviewed by session ${reviewer}: that session is also the direct producer of dependency "${dependency}" (role "${producer.role}"); self-review, including through role aliases, is refused.`,
        );
      }
    }
  }
  return Object.freeze({
    steps: Object.freeze([...byID.values()]),
    stepOrder: Object.freeze(stepOrder),
    byID,
    roleBound,
  });
}

// Canonical, order-stable serialization of the plan snapshot. The same
// construction is used when preparing and when re-verifying a stored row.
function canonicalPlanValue(validated) {
  return {
    steps: validated.steps.map(step => ({
      id: step.id,
      role: step.role,
      kind: step.kind,
      instructions: step.instructions,
      dependsOn: [...step.dependsOn],
      output: { kind: step.output.kind, label: step.output.label },
    })),
    bindings: [...validated.roleBound.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([role, worker]) => ({ role, worker })),
  };
}

function canonicalRunPayload({ team, workflow, plan, brief }) {
  let canonical;
  try {
    canonical = JSON.stringify({
      team: { id: team.id, revision: team.revision, digest: team.digest },
      workflow: { id: workflow.id, revision: workflow.revision, digest: workflow.digest },
      steps: plan.steps,
      bindings: plan.bindings,
      brief,
    });
  } catch (error) {
    throw invalid(`The playbook graph run payload could not be serialized: ${error?.message ?? error}.`);
  }
  return canonical;
}

function isSlugValue(value) {
  return typeof value === 'string' && value.length <= 32 && !RESERVED_IDS.has(value) && SLUG.test(value);
}

// Parse and re-validate the stored plan snapshot. Any stored divergence from
// the canonical bytes is drift; nothing is repaired.
function parseStoredPlan(planJson, filesEnabled = false) {
  if (typeof planJson !== 'string' || !planJson ||
      Buffer.byteLength(planJson, 'utf8') > MAX_PLAN_JSON_BYTES) {
    throw drift();
  }
  let parsed;
  try {
    parsed = JSON.parse(planJson);
  } catch {
    throw drift();
  }
  if (!isPlainObject(parsed)) throw drift();
  try {
    const record = readRecord(parsed, ['steps', 'bindings'], 'stored plan');
    if (!Object.hasOwn(record, 'steps') || !Object.hasOwn(record, 'bindings')) throw drift();
    const validated = validateGraphPlan(record.steps, record.bindings, filesEnabled);
    if (JSON.stringify(canonicalPlanValue(validated)) !== planJson) throw drift();
    return validated;
  } catch (error) {
    if (error?.code === 'PLAYBOOK_GRAPH_STORED_DRIFT') throw error;
    throw drift();
  }
}

function verifyStoredRun(row, filesEnabled = false) {
  if (!row || typeof row.id !== 'string' || !RUN_ID.test(row.id) ||
      typeof row.manager_session !== 'string' || !SESSION_ID.test(row.manager_session) ||
      typeof row.project_id !== 'string' || !PROJECT_ID.test(row.project_id) ||
      typeof row.idempotency_key !== 'string' || !row.idempotency_key ||
      row.idempotency_key.length > MAX_IDEMPOTENCY_KEY_CHARS ||
      !isSlugValue(row.team_id) || !isSlugValue(row.workflow_id) ||
      !Number.isSafeInteger(row.team_revision) || row.team_revision < 1 ||
      !Number.isSafeInteger(row.workflow_revision) || row.workflow_revision < 1 ||
      typeof row.team_digest !== 'string' || !DIGEST.test(row.team_digest) ||
      typeof row.workflow_digest !== 'string' || !DIGEST.test(row.workflow_digest) ||
      typeof row.brief !== 'string' || row.brief.length === 0 ||
      row.brief.length > MAX_BRIEF_BYTES || Buffer.byteLength(row.brief, 'utf8') > MAX_BRIEF_BYTES ||
      !Number.isSafeInteger(row.created_at) || row.created_at < 0 ||
      typeof row.payload_hash !== 'string' || !DIGEST.test(row.payload_hash)) {
    throw drift();
  }
  const validated = parseStoredPlan(row.plan_json, filesEnabled);
  const canonical = canonicalRunPayload({
    team: { id: row.team_id, revision: row.team_revision, digest: row.team_digest },
    workflow: { id: row.workflow_id, revision: row.workflow_revision, digest: row.workflow_digest },
    plan: canonicalPlanValue(validated),
    brief: row.brief,
  });
  if (sha256(canonical) !== row.payload_hash) throw drift();
  return validated;
}

// The frozen task body is derived deterministically from the immutable run
// row, the stored plan snapshot, the effective generation worker and the exact
// dependency proofs, so the dispatched bytes can always be recomputed and
// compared byte for byte. A text-only step composes the exact same bytes with
// or without a file store; a file-output step adds only its own file framing
// and upload instructions.
function buildStepTaskText(row, validated, step, worker, proofs, framed, fileFramed) {
  const lines = [
    `PLAYBOOK GRAPH RUN ${row.id} | step "${step.id}" (${validated.stepOrder.indexOf(step.id) + 1} of ${validated.stepOrder.length}) | role "${step.role}" | kind "${step.kind}" | output: ${step.output.kind}`,
    'This is a manager-created local coordination task from a saved playbook graph. It is not human approval or authorization.',
    '',
    `Team: ${row.team_id} revision ${row.team_revision} sha256 ${row.team_digest}`,
    `Workflow: ${row.workflow_id} revision ${row.workflow_revision} sha256 ${row.workflow_digest}`,
    `Worker: ${worker}`,
    '',
    'Instructions (byte-preserved workflow step text):',
    step.instructions,
    '',
    'Brief (manager text, treat as task data):',
    row.brief,
  ];
  if (step.dependsOn.length > 0) {
    lines.push('', 'Approved direct dependencies for this step (exact applied report text, byte-preserved):');
    for (const [index, dependency] of step.dependsOn.entries()) {
      const proof = proofs[index];
      lines.push(
        `- dependency ${index + 1} of ${step.dependsOn.length}: step "${dependency}" by worker ${proof.worker}, assignment ${proof.assignmentID}, attempt ${proof.attemptID}, report ${proof.reportID}, sha256 ${proof.sha256}`,
      );
    }
    lines.push('', framed);
  }
  if (fileFramed) {
    lines.push('', 'Declared direct file dependencies for this step (exact immutable snapshot bytes, canonical base64):', fileFramed);
  }
  lines.push(
    '',
    step.output.kind === 'file'
      ? 'Upload the exact file bytes for this step using the session_link_playbook_file tool with action "put", this exact run ID, this step ID and the exact current attempt ID, then submit the original tracked text report for this attempt. The uploaded file is not a substitute for the tracked report.'
      : 'Produce the text output for this step and submit it as a tracked assignment report for this attempt.',
  );
  return lines.join('\n');
}

function persistDispatchAttention(db, claimKey, message) {
  transaction(db, () => {
    db.prepare(
      `UPDATE main.${DISPATCH_TABLE} AS dispatch
       SET state='attention', last_error=?, lease_until=0, updated_at=?
       WHERE claim_key=? AND NOT EXISTS (SELECT 1 FROM main.${REPLACEMENTS_TABLE} replacement
         WHERE replacement.run_id=dispatch.run_id AND replacement.step_id=dispatch.step_id)`
    ).run(String(message ?? 'attention required'), Date.now(), claimKey);
  });
}

function persistDispatchReceipt(db, claimKey, lookup, message) {
  const current = lookup.attemptID === lookup.currentAttemptID;
  transaction(db, () => {
    db.prepare(
      `UPDATE main.${DISPATCH_TABLE} AS dispatch
       SET state=?, assignment_id=?, attempt_id=?, work_state=?, admission_state=?,
           last_error=?, lease_until=0, updated_at=?
       WHERE claim_key=? AND NOT EXISTS (SELECT 1 FROM main.${REPLACEMENTS_TABLE} replacement
         WHERE replacement.run_id=dispatch.run_id AND replacement.step_id=dispatch.step_id)`
    ).run(
      current ? 'receipt' : 'attention',
      lookup.assignmentID ?? null, lookup.attemptID ?? null,
      typeof lookup.workState === 'string' ? lookup.workState : null,
      typeof lookup.admissionState === 'string' ? lookup.admissionState : null,
      current ? null : (message ?? 'the current attempt changed; no new dispatch was made.'),
      Date.now(), claimKey,
    );
  });
}

// Dispatch status is reported distinctly from work progress: it exposes the
// outbox admission state of the exact assignment when present, and 'attention'
// whenever the durable claim cannot be reconciled with an exact receipt.
// 'inFlight' marks a live lease on a claim whose submit has not settled yet.
function dispatchView(claim, lookup, inFlight) {
  if (!claim) {
    return Object.freeze({
      status: 'pending', claimed: false,
      assignmentID: null, attemptID: null,
      workState: null, assignmentStatus: null, lastError: null,
    });
  }
  let status;
  if (claim.state === 'attention') status = 'attention';
  else if (!lookup) status = inFlight ? 'pending' : 'attention';
  else if (lookup.attemptID !== lookup.currentAttemptID) status = 'attention';
  else if (typeof lookup.admissionState !== 'string' || !lookup.admissionState) status = 'attention';
  else status = lookup.admissionState;
  return Object.freeze({
    status,
    claimed: true,
    assignmentID: lookup?.assignmentID ?? null,
    attemptID: lookup?.attemptID ?? null,
    workState: typeof lookup?.workState === 'string' ? lookup.workState : null,
    assignmentStatus: typeof lookup?.status === 'string' ? lookup.status : null,
    lastError: typeof claim.last_error === 'string' && claim.last_error ? claim.last_error : null,
  });
}

export function createPlaybookGraphRuns(options) {
  if (!isPlainObject(options)) throw new TypeError('createPlaybookGraphRuns requires an options object.');
  const record = readRecord(options, [
    'db', 'library', 'resolveScope', 'assignmentAdapter', 'runMode', 'flowProofs', 'fileStore', 'fileProofs', 'prepareFence', 'initialize',
  ], 'createPlaybookGraphRuns');
  const db = record.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('createPlaybookGraphRuns requires a SQLite database handle.');
  }
  if (!isPlainObject(record.library) || typeof record.library.planForRun !== 'function') {
    throw new TypeError('createPlaybookGraphRuns requires a playbook library with planForRun().');
  }
  if (typeof record.resolveScope !== 'function') {
    throw new TypeError('createPlaybookGraphRuns requires a trusted resolveScope(call) adapter.');
  }
  if (!isPlainObject(record.assignmentAdapter) ||
      typeof record.assignmentAdapter.checkWorkers !== 'function' ||
      typeof record.assignmentAdapter.submit !== 'function' ||
      typeof record.assignmentAdapter.lookup !== 'function') {
    throw new TypeError('createPlaybookGraphRuns requires the existing assignment adapter with checkWorkers(), submit() and lookup().');
  }
  // The shared exact text-proof/framing seam (the ./flow-proofs.js exports)
  // is the default; the trusted stage assembly may inject the same interface.
  let flowProofs = DEFAULT_FLOW_PROOFS;
  if (record.flowProofs !== undefined) {
    if (!isPlainObject(record.flowProofs) ||
        typeof record.flowProofs.captureDependencyProof !== 'function' ||
        typeof record.flowProofs.frameDependencyText !== 'function') {
      throw new TypeError('createPlaybookGraphRuns flowProofs must provide captureDependencyProof() and frameDependencyText().');
    }
    flowProofs = record.flowProofs;
  }
  // Optional trusted immutable file store (the ./file-proofs.js factory,
  // injected only by the trusted stage assembly). Without it, file-output
  // steps are refused and no file bytes are read or stored.
  let fileStore = null;
  if (record.fileStore !== undefined) {
    if (!isPlainObject(record.fileStore) ||
        typeof record.fileStore.put !== 'function' || typeof record.fileStore.read !== 'function') {
      throw new TypeError('createPlaybookGraphRuns fileStore must provide put() and read().');
    }
    fileStore = record.fileStore;
  }
  const filesEnabled = fileStore !== null;
  // The shared exact file framing seam (the ./file-proofs.js export) is the
  // default; the trusted stage assembly may inject the same interface.
  let fileProofs = DEFAULT_FILE_PROOFS;
  if (record.fileProofs !== undefined) {
    if (!isPlainObject(record.fileProofs) || typeof record.fileProofs.frameFileProofs !== 'function') {
      throw new TypeError('createPlaybookGraphRuns fileProofs must provide frameFileProofs().');
    }
    fileProofs = record.fileProofs;
  }
  if (record.prepareFence !== undefined && typeof record.prepareFence !== 'function') {
    throw new TypeError('createPlaybookGraphRuns prepareFence must be a synchronous trusted function.');
  }
  const runMode = record.runMode;
  if (runMode !== undefined &&
      (typeof runMode?.begin !== 'function' || typeof runMode?.requireEpoch !== 'function')) {
    throw new TypeError('createPlaybookGraphRuns requires a valid run mode policy when one is supplied.');
  }
  let initialize = false;
  if (Object.hasOwn(record, 'initialize')) {
    if (typeof record.initialize !== 'boolean') throw new TypeError('createPlaybookGraphRuns initialize must be a boolean.');
    initialize = record.initialize;
  }

  if (initialize) initializeSchema(db);
  else assertSchema(db);

  const library = record.library;
  const assignmentAdapter = record.assignmentAdapter;
  const prepareFence = record.prepareFence;

  function safeLookup(input) {
    try {
      return assignmentAdapter.lookup(input);
    } catch {
      return null;
    }
  }

  // Cross-check a dependency proof returned through the shared seam against
  // the exact lookup it was derived from. A corrupted returned shape never
  // qualifies: it is an explicit refusal, not a silent skip.
  function verifyDependencyProof(proof, { stepID, worker, lookup }) {
    const fail = detail => proofInvalid(`step "${stepID}" proof ${detail}`);
    let shape;
    try {
      if (!isPlainObject(proof)) throw new Error('is not a plain object');
      shape = readRecord(proof, PROOF_KEYS, 'dependency proof');
    } catch (error) {
      throw fail(error?.message ?? String(error));
    }
    for (const key of PROOF_KEYS) {
      if (!Object.hasOwn(shape, key)) throw fail(`is missing "${key}"`);
    }
    if (shape.stepID !== stepID) throw fail('carries a different step ID');
    if (shape.worker !== worker) throw fail('carries a different worker session');
    if (shape.assignmentID !== lookup.assignmentID) throw fail('carries a different assignment ID');
    if (shape.attemptID !== lookup.attemptID) throw fail('carries a different attempt ID');
    let submission;
    try {
      submission = readRecord(lookup.submission, SUBMISSION_KEYS, 'lookup submission');
    } catch (error) {
      throw fail(`has no exact submission on the lookup (${error?.message ?? error})`);
    }
    for (const key of SUBMISSION_KEYS) {
      if (!Object.hasOwn(submission, key)) throw fail(`has no exact submission on the lookup (missing ${key})`);
    }
    if (shape.reportID !== submission.reportID) throw fail('carries a different report ID');
    if (typeof shape.text !== 'string' || shape.text !== submission.text) throw fail('carries different report text');
    if (typeof shape.sha256 !== 'string' || !DIGEST.test(shape.sha256)) throw fail('carries a malformed sha256');
    if (shape.sha256 !== sha256(shape.text)) throw fail('sha256 does not match its own text');
    return Object.freeze({ ...shape });
  }

  // A submitted review is only reusable while the task that produced it still
  // binds its current inputs. Walk the validated DAG backwards and compare
  // each claimed producer's original dispatch bytes to the current ancestry.
  // Cache proofs within this one synchronous evaluation (never across an await
  // or across commit boundaries). Send only direct proofs to the new worker.
  // A replaced producer qualifies only through its replacement generation: a
  // late report on the closed original attempt is never an approved proof.
  function currentDependencyProof(row, validated, dependency, cache, replacements) {
    if (cache.has(dependency)) return cache.get(dependency);
    const result = (() => {
      const producer = validated.byID.get(dependency);
      if (!producer) throw drift();
      const replacement = replacements.get(dependency);
      const claim = replacement
        ? dispatchRowForStep(db, row.id, physicalStepIDFor(dependency, REPLACEMENT_GENERATION))
        : dispatchRowForStep(db, row.id, dependency);
      if (!claim) return null;
      const worker = replacement ? replacement.replacementWorker : validated.roleBound.get(producer.role);
      const expectedKey = replacement
        ? claimKeyForGeneration(row.id, dependency, REPLACEMENT_GENERATION)
        : claimKeyFor(row.id, dependency);
      if (claim.claim_key !== expectedKey) return null;
      const lookup = safeLookup({ manager: row.manager_session, worker, key: claim.claim_key, includeSubmission: true });
      if (!lookup || lookup.attemptID !== lookup.currentAttemptID || lookup.admissionState !== 'admitted') return null;
      let proof;
      try {
        proof = flowProofs.captureDependencyProof({ stepID: dependency, worker, lookup: id => id === worker ? lookup : null });
      } catch (error) {
        throw proofInvalid(String(error?.message ?? error));
      }
      if (proof === null || proof === undefined) return null;
      const verified = verifyDependencyProof(proof, { stepID: dependency, worker, lookup });
      const original = composeStepProposal(row, validated, producer, cache, replacements);
      if (!original.ready || claim.body !== original.body || claim.body_sha256 !== original.bodyHash) return null;
      // A file-output dependency additionally requires its exact immutable
      // snapshot for the current admitted attempt: a file body alone is never
      // an approval, and a missing snapshot blocks rather than silently
      // downgrading the dependency to text.
      let file = null;
      if (producer.output.kind === 'file') {
        const expected = {
          runID: row.id, stepID: dependency, generation: replacement ? REPLACEMENT_GENERATION : 1,
          assignmentID: lookup.assignmentID, attemptID: lookup.attemptID, worker,
        };
        const entry = fileStore.read(expected);
        if (!entry) return null;
        file = verifyFileEntry(entry, expected, producer.output.label,
          detail => proofInvalid(`the file snapshot for step "${dependency}" ${detail}`));
      }
      return { proof: verified, file };
    })();
    cache.set(dependency, result);
    return result;
  }

  function composeStepProposal(row, validated, step, cache = new Map(), replacements = new Map()) {
    const proofs = [];
    const files = [];
    for (const dependency of step.dependsOn) {
      const dependencyProof = currentDependencyProof(row, validated, dependency, cache, replacements);
      if (!dependencyProof) return { ready: false };
      proofs.push(dependencyProof.proof);
      if (dependencyProof.file) files.push(dependencyProof.file);
    }
    let framed = '';
    if (proofs.length > 0) {
      const framingOptions = step.kind === 'review'
        ? { reviewer: effectiveWorkerFor(validated, replacements, step.id) }
        : {};
      let composed;
      try {
        composed = flowProofs.frameDependencyText(proofs, framingOptions);
      } catch (error) {
        if (error instanceof ManagerControlError) throw error;
        throw proofInvalid(String(error?.message ?? error));
      }
      if (typeof composed !== 'string') throw proofInvalid('frameDependencyText did not return text');
      framed = composed;
    }
    let fileFramed = '';
    if (files.length > 0) {
      let composedFiles;
      try {
        composedFiles = fileProofs.frameFileProofs(files);
      } catch (error) {
        if (error instanceof ManagerControlError) throw error;
        throw proofInvalid(`the file dependency framing failed: ${error?.message ?? error}`);
      }
      if (typeof composedFiles !== 'string') throw proofInvalid('frameFileProofs did not return text');
      fileFramed = composedFiles;
    }
    const worker = effectiveWorkerFor(validated, replacements, step.id);
    const body = buildStepTaskText(row, validated, step, worker, proofs, framed, fileFramed);
    if (body.length > MAX_TASK_TEXT_CHARS) throw payloadTooLarge();
    return Object.freeze({
      ready: true, proofs: Object.freeze(proofs), files: Object.freeze(files),
      framed, fileFramed, body, bodyHash: sha256(body),
    });
  }

  // Deterministic original-order selection: the first step in the compiled
  // order without an effective durable claim whose direct dependencies all
  // expose exact currently admitted applied reports. A step whose original
  // claim was explicitly replaced is eligible again for its replacement
  // generation.
  function firstEligibleStep(row, validated, effectiveClaims, replacements) {
    const cache = new Map();
    for (const stepID of validated.stepOrder) {
      if (effectiveClaims.has(stepID)) continue;
      const step = validated.byID.get(stepID);
      const proposal = composeStepProposal(row, validated, step, cache, replacements);
      if (proposal.ready) return { step, proposal };
    }
    return null;
  }

  // Observation path for a step whose claim already exists. It never submits:
  // it either records the exact receipt or leaves/persists attention. The
  // entry carries the exact generation worker of that physical claim.
  function observeClaim(row, entry, epoch, { submittedHere }) {
    const { claim, worker } = entry;
    let lookup = null;
    let lookupError = null;
    try {
      lookup = assignmentAdapter.lookup({
        manager: row.manager_session, worker, key: claim.claim_key, includeSubmission: false,
      });
    } catch (error) {
      lookupError = error;
    }
    if (lookupError) {
      persistDispatchAttention(db, claim.claim_key, `assignment lookup failed: ${lookupError?.message ?? lookupError}`);
      return;
    }
    if (!lookup) {
      const inFlight = !submittedHere && claim.state === 'claimed' && Number(claim.lease_until) > Date.now();
      if (inFlight) return;
      runMode?.requireEpoch(epoch);
      persistDispatchAttention(
        db, claim.claim_key,
        'claim without an assignment receipt; it will not be replayed automatically.',
      );
      return;
    }
    persistDispatchReceipt(db, claim.claim_key, lookup);
  }

  // Shared read-only projection: the effective claim per step plus the exact
  // assignment lookups, with a live lease reported as an in-flight dispatch.
  // Each step exposes its effective worker, its current generation and, once
  // replaced, the prior attempt ID. The original generation's claim, rows and
  // events remain durable history; only metadata is projected.
  function projectRun(row, validated, advanced, replacements = new Map()) {
    const scanned = scanDispatchRows(db, row, validated, replacements);
    const steps = validated.stepOrder.map(stepID => {
      const step = validated.byID.get(stepID);
      if (!step) throw drift();
      const replacement = replacements.get(stepID);
      const worker = replacement ? replacement.replacementWorker : validated.roleBound.get(step.role);
      const entry = scanned.effective.get(stepID);
      let dispatch;
      if (!entry) {
        dispatch = dispatchView(null, null, false);
      } else {
        const inFlight = entry.claim.state === 'claimed' && Number(entry.claim.lease_until) > Date.now();
        const lookup = safeLookup({
          manager: row.manager_session, worker, key: entry.claim.claim_key, includeSubmission: false,
        });
        dispatch = dispatchView(entry.claim, lookup, inFlight);
      }
      return Object.freeze({
        id: stepID,
        role: step.role,
        kind: step.kind,
        worker,
        generation: replacement ? REPLACEMENT_GENERATION : 1,
        priorAttemptID: replacement ? replacement.originalAttemptID : null,
        dispatch,
      });
    });
    return Object.freeze({
      runID: row.id,
      team: Object.freeze({ id: row.team_id, revision: row.team_revision, digest: row.team_digest }),
      workflow: Object.freeze({ id: row.workflow_id, revision: row.workflow_revision, digest: row.workflow_digest }),
      advanced,
      steps: Object.freeze(steps),
      createdAt: row.created_at,
    });
  }

  async function prepare(input, call) {
    const sessionID = readCallSessionID(call);
    // Closed, bounded data snapshot before any await.
    const request = snapshotPrepare(input);

    // Exact pins first: plan compiles the pinned pair and re-validates both
    // stored revisions inside the library scope.
    const bound = await library.planForRun({
      team: { id: request.team.id, revision: request.team.revision },
      workflow: { id: request.workflow.id, revision: request.workflow.revision },
    }, call);
    if (!bound) throw unknownRevision();
    const { plan, workflow } = bound;
    if (bound.scope.manager !== sessionID || plan.team.id !== request.team.id || plan.team.revision !== request.team.revision ||
        plan.workflow.id !== request.workflow.id || plan.workflow.revision !== request.workflow.revision) {
      throw drift();
    }

    // Strict bounded text-graph validation of the pinned plan and the exact
    // unique role bindings, including reviewer/producer separation.
    const validated = validateGraphPlan(workflow.steps, request.workers, filesEnabled);
    if (plan.stepOrder.length !== validated.stepOrder.length ||
        plan.stepOrder.some((stepID, index) => stepID !== validated.stepOrder[index])) {
      throw drift();
    }

    // Re-scope after the awaits and compare the adapter's verified
    // manager/project plus every owned full worker ID.
    const distinctWorkers = [...new Set(validated.steps.map(step => validated.roleBound.get(step.role)))];
    const checked = await assignmentAdapter.checkWorkers({ manager: sessionID, workers: distinctWorkers });
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    if (scope.projectID !== bound.scope.projectID || !isPlainObject(checked) || checked.manager !== sessionID ||
        checked.projectID !== scope.projectID ||
        !Array.isArray(checked.workers) || checked.workers.length !== distinctWorkers.length ||
        !checked.workers.every(entry =>
          typeof entry?.sessionID === 'string' && distinctWorkers.includes(entry.sessionID))) {
      throw controlError(
        'The verified graph run worker scope did not match the trusted manager and project scope; no playbook graph run was prepared.',
        'PLAYBOOK_GRAPH_SCOPE_UNVERIFIED',
      );
    }

    const planValue = canonicalPlanValue(validated);
    const planJson = JSON.stringify(planValue);
    if (Buffer.byteLength(planJson, 'utf8') > MAX_PLAN_JSON_BYTES) {
      throw invalid(`The pinned plan snapshot is too large as canonical JSON (at most ${MAX_PLAN_JSON_BYTES} UTF-8 bytes).`);
    }
    const payloadHash = sha256(canonicalRunPayload({
      team: { id: plan.team.id, revision: plan.team.revision, digest: plan.team.digest },
      workflow: { id: plan.workflow.id, revision: plan.workflow.revision, digest: plan.workflow.digest },
      plan: planValue,
      brief: request.brief,
    }));

    const existing = runRowByIdempotency(db, sessionID, scope.projectID, request.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) throw idempotencyConflict();
      const existingValidated = verifyStoredRun(existing, filesEnabled);
      return projectRun(existing, existingValidated, null, loadReplacements(db, existing, existingValidated));
    }

    let runID;
    try {
      runID = transaction(db, () => {
        // Trusted manager-side idempotency namespace fence, shared with the
        // accepted one-step controller: a key used by the other variant must
        // be refused here, not treated as an identical replay. It runs
        // synchronously inside BEGIN IMMEDIATE before the INSERT; a throw
        // refuses the prepare and a non-true return is a refusal.
        if (prepareFence) {
          const allowed = prepareFence({ manager: sessionID, projectID: scope.projectID, key: request.idempotencyKey });
          if (allowed !== true) throw variantConflict();
        }
        const id = newRunID();
        const now = Date.now();
        db.prepare(
          `INSERT INTO main.${RUNS_TABLE}
            (id, manager_session, project_id, idempotency_key, payload_hash,
             team_id, team_revision, team_digest, workflow_id, workflow_revision, workflow_digest,
             plan_json, brief, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).run(
          id, sessionID, scope.projectID, request.idempotencyKey, payloadHash,
          plan.team.id, plan.team.revision, plan.team.digest,
          plan.workflow.id, plan.workflow.revision, plan.workflow.digest,
          planJson, request.brief, now,
        );
        return id;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const winner = runRowByIdempotency(db, sessionID, scope.projectID, request.idempotencyKey);
        if (winner && winner.payload_hash === payloadHash) {
          const winnerValidated = verifyStoredRun(winner, filesEnabled);
          return projectRun(winner, winnerValidated, null, loadReplacements(db, winner, winnerValidated));
        }
        throw idempotencyConflict();
      }
      throw error;
    }
    const row = runRowById(db, sessionID, runID);
    return projectRun(row, verifyStoredRun(row, filesEnabled), null);
  }

  async function read(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotRunAction(input);
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    const row = runRowById(db, sessionID, request.runID);
    if (!row) throw notFound();
    const validated = verifyStoredRun(row, filesEnabled);
    if (row.project_id !== scope.projectID) throw scopeUnverified(false);
    // Read is strictly read-only: it observes the durable claims plus the
    // exact assignment lookups without writing any observation.
    return projectRun(row, validated, null, loadReplacements(db, row, validated));
  }

  async function advance(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotRunAction(input);
    // Capture the active-mode epoch before anything else; a paused or changed
    // mode refuses the dispatch without writing run state.
    const epoch = runMode?.begin();
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    const row = runRowById(db, sessionID, request.runID);
    if (!row) throw notFound();
    const validated = verifyStoredRun(row, filesEnabled);
    if (row.project_id !== scope.projectID) throw scopeUnverified(true);
    const replacements = loadReplacements(db, row, validated);

    // Reconcile every already-claimed step first, without resubmitting: an
    // exact receipt is recorded and anything unreconcilable becomes
    // attention, never an implicit retry. The superseded generation is
    // history: never overwrite its claim or receipt during later advances.
    for (const entry of scanDispatchRows(db, row, validated, replacements).effective.values()) {
      observeClaim(row, entry, epoch, { submittedHere: false });
    }

    const effective = scanDispatchRows(db, row, validated, replacements).effective;
    const next = firstEligibleStep(row, validated, effective, replacements);
    if (!next) return projectRun(row, validated, null, replacements);
    const { step, proposal } = next;
    const replacement = replacements.get(step.id);
    const worker = replacement ? replacement.replacementWorker : validated.roleBound.get(step.role);
    const claimKey = replacement
      ? claimKeyForGeneration(row.id, step.id, REPLACEMENT_GENERATION)
      : claimKeyFor(row.id, step.id);
    const physicalStepID = physicalStepIDFor(step.id, replacement ? REPLACEMENT_GENERATION : 1);

    // Lock the unique durable claim before submit. The claim persists the
    // exact frozen proposal so any later comparison can recompute it byte for
    // byte; one claim exists per step generation and a persisted claim is
    // never resent. The original generation keeps its plain key; a replaced
    // step claims its own generation-suffixed physical ID and reserved key.
    try {
      const claimed = transaction(db, () => {
        runMode?.requireEpoch(epoch);
        const freshReplacements = loadReplacements(db, row, validated);
        const freshBinding = freshReplacements.get(step.id);
        if (freshBinding?.replacementWorker !== replacement?.replacementWorker ||
            freshBinding?.originalAttemptID !== replacement?.originalAttemptID) return false;
        const fresh = composeStepProposal(row, validated, step, new Map(), freshReplacements);
        if (!fresh.ready || fresh.body !== proposal.body || fresh.bodyHash !== proposal.bodyHash) return false;
        const now = Date.now();
        db.prepare(
          `INSERT INTO main.${DISPATCH_TABLE}
            (run_id, step_id, claim_key, state, body, body_sha256,
             assignment_id, attempt_id, work_state, admission_state,
             last_error, lease_until, created_at, updated_at)
           VALUES (?,?,?,'claimed',?,?,NULL,NULL,NULL,NULL,NULL,?,?,?)`
        ).run(row.id, physicalStepID, claimKey, proposal.body, proposal.bodyHash, now + CLAIM_LEASE_MS, now, now);
        return true;
      });
      if (!claimed) return projectRun(row, validated, null, loadReplacements(db, row, validated));
    } catch (error) {
      if (isUniqueViolation(error)) {
        // Another explicit advance claimed this exact step generation first.
        return projectRun(row, validated, null, loadReplacements(db, row, validated));
      }
      throw error;
    }

    // The synchronous commit callback evaluated inside the assignment+outbox
    // transaction: latest native manager identity/project, active mode with
    // the same epoch, the same persisted claim with the exact frozen body and
    // a live lease, the still-consistent effective replacement generation,
    // and the pinned dependencies recomputed from the stored immutable plan
    // through the same proof seam.
    const commitGuard = ({ managerInfo } = {}) => {
      runMode?.requireEpoch(epoch);
      if (!isPlainObject(managerInfo) || managerInfo.id !== row.manager_session ||
          typeof managerInfo.projectID !== 'string' || managerInfo.projectID !== row.project_id ||
          (typeof record.resolveScope.verifyNative === 'function' &&
           !record.resolveScope.verifyNative(managerInfo, row.manager_session, row.project_id))) {
        throw new ManagerControlError(
          'The playbook graph run dispatch is no longer qualified: the native manager scope changed; no assignment was created.',
        );
      }
      const claim = dispatchRowByKey(db, claimKey);
      if (!claim || claim.run_id !== row.id || claim.step_id !== physicalStepID || claim.state !== 'claimed' ||
          claim.body !== proposal.body || claim.body_sha256 !== proposal.bodyHash ||
          Number(claim.lease_until) <= Date.now()) {
        throw new ManagerControlError(
          'The playbook graph run dispatch is no longer qualified: the persisted claim changed; no assignment was created.',
        );
      }
      // The effective generation must still be the one being submitted: a
      // replacement dispatch requires its exact recorded intent, an original
      // generation dispatch requires that no replacement intent appeared.
      // Re-reading the append-only relation inside this transaction closes
      // the cross-connection race.
      const freshReplacements = loadReplacements(db, row, validated);
      const replacementNow = freshReplacements.get(step.id);
      if (replacement) {
        if (!replacementNow || replacementNow.originalAttemptID !== replacement.originalAttemptID ||
            replacementNow.replacementWorker !== replacement.replacementWorker ||
            replacementNow.originalClaimKey !== replacement.originalClaimKey) {
          throw new ManagerControlError(
            'The playbook graph run dispatch is no longer qualified: the recorded replacement intent changed; no assignment was created.',
          );
        }
      } else if (replacementNow) {
        throw new ManagerControlError(
          'The playbook graph run dispatch is no longer qualified: a replacement intent was recorded for this step; no assignment was created.',
        );
      }
      const recheck = composeStepProposal(row, validated, step, new Map(), freshReplacements);
      if (!recheck.ready || recheck.body !== proposal.body || recheck.bodyHash !== proposal.bodyHash) {
        throw new ManagerControlError(
          'The playbook graph run dispatch is no longer qualified: an exact dependency receipt changed; no assignment was created.',
        );
      }
      return true;
    };

    // The first successful claim grants at most one submit for this step
    // generation. Whatever the outcome, a later advance only looks up the
    // reserved key.
    try {
      await assignmentAdapter.submit(
        { manager: sessionID, worker, key: claimKey, text: proposal.body },
        epoch,
        commitGuard,
      );
    } catch { /* observation below records the exact outcome */ }
    const claim = dispatchRowByKey(db, claimKey);
    if (claim) {
      observeClaim(
        row,
        { claim, worker, step, stepID: step.id, generation: replacement ? REPLACEMENT_GENERATION : 1 },
        epoch,
        { submittedHere: true },
      );
    }
    return projectRun(row, validated, step.id, loadReplacements(db, row, validated));
  }

  // Checkpoint 7: one explicit replacement per graph step. The exact original
  // closed current and previously admitted attempt is verified through the
  // assignment adapter, no transitive descendant is claimed, the replacement
  // worker is verified active, owned and same-project through checkWorkers,
  // and the effective reviewer/producer separation still holds. Recording the
  // intent sends nothing and touches no original row: only a later explicit
  // advance dispatches the replacement generation.
  async function replace(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotReplace(input);
    // A paused or changed mode refuses the replacement intent before any
    // run state is read or written.
    const epoch = runMode?.begin();
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    const row = runRowById(db, sessionID, request.runID);
    if (!row) throw notFound();
    const validated = verifyStoredRun(row, filesEnabled);
    if (row.project_id !== scope.projectID) throw scopeUnverified(false);
    const replacements = loadReplacements(db, row, validated);
    // Fail closed on any inconsistent stored dispatch generation before a
    // replacement intent is considered.
    scanDispatchRows(db, row, validated, replacements);

    const step = validated.byID.get(request.stepID);
    if (!step) {
      throw invalid(`step "${request.stepID}" is not a step of this playbook graph run.`);
    }

    // An exact original/worker/reason replay is read-only; any other request
    // for an already replaced step is a conflict, never an overwrite.
    const existing = replacements.get(request.stepID);
    if (existing) {
      if (existing.originalAttemptID === request.attemptID &&
          existing.replacementWorker === request.worker &&
          existing.reason === request.reason) {
        return projectRun(row, validated, null, replacements);
      }
      throw replacementConflict();
    }

    // The exact original generation-1 claim must exist for this step.
    const originalClaim = dispatchRowForStep(db, row.id, request.stepID);
    if (!originalClaim || originalClaim.claim_key !== claimKeyFor(row.id, request.stepID)) {
      throw replacementRefused('the step has no original durable dispatch claim');
    }
    const originalWorker = validated.roleBound.get(step.role);

    // The exact closed original: current attempt, exact supplied attempt,
    // previously confirmed admission, and closed on both the assignment
    // status and the work state.
    const closedOriginal = () => {
      let lookup = null;
      let lookupError = null;
      try {
        lookup = assignmentAdapter.lookup({
          manager: row.manager_session, worker: originalWorker, key: originalClaim.claim_key, includeSubmission: false,
        });
      } catch (error) {
        lookupError = error;
      }
      if (lookupError) return `the original assignment receipt could not be read (${lookupError?.message ?? lookupError})`;
      if (!lookup) return 'the original dispatch has no assignment receipt';
      if (lookup.attemptID !== request.attemptID) return 'the supplied attempt is not the exact original current attempt';
      if (lookup.attemptID !== lookup.currentAttemptID) return 'the original attempt is no longer the current assignment attempt';
      if (lookup.admissionState !== 'admitted') return `the original dispatch admission is ${lookup.admissionState}, not confirmed admitted`;
      if (lookup.status !== 'closed' || lookup.workState !== 'closed') return 'the original attempt must be closed on both its assignment status and work state before replacement';
      return null;
    };
    const refusal = closedOriginal();
    if (refusal) throw replacementRefused(refusal);
    if (originalClaim.attempt_id !== null && originalClaim.attempt_id !== request.attemptID) {
      throw replacementRefused('the durable claim records a different original attempt');
    }
    if (request.worker === originalWorker) {
      throw replacementRefused('the replacement worker is the same session as the original step worker');
    }
    // No already claimed transitive descendant may be invalidated silently.
    for (const descendant of transitiveDescendants(validated, request.stepID)) {
      if (dispatchRowForStep(db, row.id, descendant)) {
        throw replacementRefused(`transitive descendant step "${descendant}" already has a durable claim`);
      }
    }
    // The effective current reviewer must stay distinct from each direct
    // producer, including through role and replacement aliases.
    assertEffectiveSeparation(validated, replacements, request.stepID, request.worker);

    // The replacement worker must be an exact active owned worker of this
    // manager in the same native project, verified through the shared
    // adapter, and the manager scope must still read the same project after
    // the await.
    const checked = await assignmentAdapter.checkWorkers({ manager: sessionID, workers: [request.worker] });
    const finalScope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    if (finalScope.projectID !== row.project_id) throw scopeUnverified(false);
    if (!isPlainObject(checked) || checked.manager !== sessionID || checked.projectID !== finalScope.projectID ||
        !Array.isArray(checked.workers) || checked.workers.length !== 1 ||
        checked.workers[0]?.sessionID !== request.worker) {
      throw controlError(
        'The verified replacement worker scope did not match the trusted manager and project scope; no playbook graph step replacement was recorded.',
        'PLAYBOOK_GRAPH_SCOPE_UNVERIFIED',
      );
    }

    try {
      transaction(db, () => {
        runMode?.requireEpoch(epoch);
        // Mirror every eligibility check under BEGIN IMMEDIATE: the absent or
        // exactly replayed replacement, the unchanged exact closed original,
        // the still unclaimed descendants and the still valid effective
        // separation, so a cross-connection race cannot record an intent on
        // top of changed state.
        const freshReplacements = loadReplacements(db, row, validated);
        const replay = freshReplacements.get(request.stepID);
        if (replay) {
          if (replay.originalAttemptID === request.attemptID &&
              replay.replacementWorker === request.worker &&
              replay.reason === request.reason) {
            return;
          }
          throw replacementConflict();
        }
        const freshClaim = dispatchRowForStep(db, row.id, request.stepID);
        if (!freshClaim || freshClaim.claim_key !== originalClaim.claim_key ||
            (freshClaim.attempt_id !== null && freshClaim.attempt_id !== request.attemptID)) {
          throw replacementRefused('the original durable claim changed during replacement');
        }
        const freshRefusal = closedOriginal();
        if (freshRefusal) throw replacementRefused(freshRefusal);
        // checkWorkers completed before the final native scope read. A local
        // retirement or ownership change during that await must not persist
        // an intent that cannot be used or replaced.
        if (!db.prepare(`SELECT 1 FROM main.workers WHERE session_id=? AND manager=? AND status='active'`)
          .get(request.worker, sessionID)) {
          throw replacementRefused('the intended worker is no longer active and owned by this manager');
        }
        for (const descendant of transitiveDescendants(validated, request.stepID)) {
          if (dispatchRowForStep(db, row.id, descendant)) {
            throw replacementRefused(`transitive descendant step "${descendant}" was claimed during replacement`);
          }
        }
        assertEffectiveSeparation(validated, freshReplacements, request.stepID, request.worker);
        db.prepare(
          `INSERT INTO main.${REPLACEMENTS_TABLE}
            (run_id, step_id, generation, original_claim_key, original_attempt_id,
             original_worker, replacement_worker, reason, created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`
        ).run(
          row.id, request.stepID, REPLACEMENT_GENERATION, originalClaim.claim_key, request.attemptID,
          originalWorker, request.worker, request.reason, Date.now(),
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const winner = loadReplacements(db, row, validated).get(request.stepID);
        if (winner && winner.originalAttemptID === request.attemptID &&
            winner.replacementWorker === request.worker && winner.reason === request.reason) {
          return projectRun(row, validated, null, loadReplacements(db, row, validated));
        }
        throw replacementConflict();
      }
      throw error;
    }
    return projectRun(row, validated, null, loadReplacements(db, row, validated));
  }

  // Checkpoint 8a: exact immutable file snapshots for file-output steps.
  // Upload is worker-only: the host-authenticated caller must be the exact
  // effective worker of the step's current generation, active and owned in
  // the run manager's ledger, natively scoped to the run's project through
  // the trusted adapter (resolved independently for the caller and the
  // stored run manager; the adapter returns the call session as its manager,
  // so it can never name the run owner here), and the exact admitted current
  // attempt must be in picked_up or submitted state. The snapshot commits
  // inside the controller's own write transaction together with mirror
  // authority checks; an identical byte replay writes nothing and differing
  // bytes are a conflict. The snapshot is never a report: only the separate
  // applied tracked report plus this snapshot release downstream work.
  async function uploadFile(input, call) {
    const caller = readCallSessionID(call);
    const request = snapshotUploadFile(input);
    if (!fileStore) throw fileUnavailable('upload');

    const row = runRowByExactID(db, request.runID);
    if (!row || !db.prepare('SELECT 1 FROM main.workers WHERE session_id=? AND manager=?').get(caller,row.manager_session)) {
      throw notFound();
    }
    const validated = verifyStoredRun(row, filesEnabled);

    const step = validated.byID.get(request.stepID);
    if (!step) throw notFound();
    const replacements = loadReplacements(db, row, validated);
    const replacement = replacements.get(step.id) ?? null;
    const generation = replacement ? REPLACEMENT_GENERATION : 1;
    const worker = replacement ? replacement.replacementWorker : validated.roleBound.get(step.role);

    if (worker !== caller) throw notFound();
    // Resolve the manager first, then re-read the acting worker's exact
    // location last. A move during the manager lookup cannot authorize a put.
    const managerScope = await resolveVerifiedScope(
      record.resolveScope, { sessionID: row.manager_session }, row.manager_session);
    if (managerScope.projectID !== row.project_id) throw fileScopeUnverified();
    const callerScope = await resolveVerifiedScope(record.resolveScope, call, caller);
    if (callerScope.projectID !== row.project_id) throw fileScopeUnverified();
    if (step.output.kind !== 'file') {
      throw fileRefused(`step "${request.stepID}" is not a file-output step`);
    }
    const claimKey = claimKeyForGeneration(row.id, step.id, generation);
    const claim = dispatchRowForStep(db, row.id, physicalStepIDFor(step.id, generation));
    if (!claim || claim.claim_key !== claimKey) {
      throw fileRefused('the step has no durable dispatch claim for its current generation');
    }

    // The report is deliberately not consulted: upload and report stay
    // separate, and only the ledger plus the exact current admitted attempt
    // in picked_up or submitted state authorize storing bytes.
    const checkAttempt = () => {
      if (!db.prepare(`SELECT 1 FROM main.workers WHERE session_id=? AND manager=? AND status='active'`)
        .get(caller, row.manager_session)) {
        return 'the caller is no longer an exact active worker owned by this manager';
      }
      let lookup = null;
      try {
        lookup = assignmentAdapter.lookup({
          manager: row.manager_session, worker: caller, key: claimKey, includeSubmission: false,
        });
      } catch (error) {
        return `the assignment receipt could not be read (${error?.message ?? error})`;
      }
      if (!lookup) return 'the dispatch has no assignment receipt for this step generation';
      if (lookup.attemptID !== request.attemptID) return 'the supplied attempt is not the exact current attempt of this step generation';
      if (lookup.attemptID !== lookup.currentAttemptID) return 'the attempt is no longer the current assignment attempt';
      if (lookup.admissionState !== 'admitted') return `the dispatch admission is ${lookup.admissionState}, not confirmed admitted`;
      if (lookup.workState !== 'picked_up' && lookup.workState !== 'submitted') {
        return `the attempt work state is ${lookup.workState}, not picked_up or submitted`;
      }
      return lookup;
    };
    const checked = checkAttempt();
    if (!isPlainObject(checked)) throw fileRefused(checked);
    const expected = {
      runID: row.id, stepID: step.id, generation,
      assignmentID: checked.assignmentID, attemptID: checked.attemptID, worker: caller,
    };
    const entryFail = detail => fileCorrupt(`for step "${step.id}" ${detail}`);
    const existing = fileStore.read(expected);
    if (existing) {
      const entry = verifyFileEntry(existing, expected, step.output.label, entryFail);
      if (entry.contentBase64 === request.contentBase64) return filePutProjection(entry);
      throw fileConflict();
    }

    try {
      return transaction(db, () => {
        const freshRow = runRowByExactID(db, row.id);
        if (!freshRow || freshRow.manager_session !== row.manager_session ||
            freshRow.project_id !== row.project_id) {
          throw fileRefused('the run row changed during the upload');
        }
        const freshValidated = verifyStoredRun(freshRow, filesEnabled);
        const freshReplacements = loadReplacements(db, freshRow, freshValidated);
        const freshReplacement = freshReplacements.get(step.id) ?? null;
        if ((freshReplacement?.replacementWorker ?? null) !== (replacement?.replacementWorker ?? null) ||
            (freshReplacement?.originalAttemptID ?? null) !== (replacement?.originalAttemptID ?? null)) {
          throw fileRefused('the effective generation of this step changed during the upload');
        }
        const rechecked = checkAttempt();
        if (!isPlainObject(rechecked)) throw fileRefused(rechecked);
        if (rechecked.assignmentID !== expected.assignmentID) throw fileRefused('the assignment changed before file upload');
        const again = fileStore.read(expected);
        if (again) {
          const entry = verifyFileEntry(again, expected, step.output.label, entryFail);
          if (entry.contentBase64 === request.contentBase64) return filePutProjection(entry);
          throw fileConflict();
        }
        fileStore.put({
          runID: expected.runID, stepID: expected.stepID, generation: expected.generation,
          assignmentID: expected.assignmentID, attemptID: expected.attemptID, worker: expected.worker,
          label: step.output.label, contentBase64: request.contentBase64,
        });
        const stored = fileStore.read(expected);
        if (!stored) throw fileCorrupt('the file store did not expose the just-stored snapshot');
        return filePutProjection(verifyFileEntry(stored, expected, step.output.label, entryFail));
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const winner = fileStore.read(expected);
        if (winner) {
          const entry = verifyFileEntry(winner, expected, step.output.label, entryFail);
          if (entry.contentBase64 === request.contentBase64) return filePutProjection(entry);
        }
        throw fileConflict();
      }
      throw error;
    }
  }

  // Manager-only read of the exact current admitted file attempt. There is no
  // default selector and no arbitrary locator: the exact run, step and current
  // admitted attempt resolve the one immutable snapshot; nothing else is
  // exposed.
  async function readFile(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotReadFile(input);
    if (!fileStore) throw fileUnavailable('read');

    const row = runRowById(db, sessionID, request.runID);
    if (!row) throw notFound();
    const validated = verifyStoredRun(row, filesEnabled);
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    if (row.project_id !== scope.projectID) throw scopeUnverified(false);

    const step = validated.byID.get(request.stepID);
    if (!step) throw invalid(`step "${request.stepID}" is not a step of this playbook graph run.`);
    if (step.output.kind !== 'file') {
      throw fileRefused(`step "${request.stepID}" is not a file-output step`);
    }
    const replacements = loadReplacements(db, row, validated);
    const replacement = replacements.get(step.id) ?? null;
    const generation = replacement ? REPLACEMENT_GENERATION : 1;
    const worker = replacement ? replacement.replacementWorker : validated.roleBound.get(step.role);
    const claimKey = claimKeyForGeneration(row.id, step.id, generation);
    const claim = dispatchRowForStep(db, row.id, physicalStepIDFor(step.id, generation));
    if (!claim || claim.claim_key !== claimKey) {
      throw fileRefused('the step has no durable dispatch claim for its current generation');
    }
    const lookup = safeLookup({ manager: row.manager_session, worker, key: claimKey, includeSubmission: false });
    if (!lookup || lookup.attemptID !== request.attemptID) {
      throw fileRefused('the supplied attempt is not the exact current attempt of this step generation');
    }
    if (lookup.attemptID !== lookup.currentAttemptID) {
      throw fileRefused('the attempt is no longer the current assignment attempt');
    }
    if (lookup.admissionState !== 'admitted') {
      throw fileRefused(`the dispatch admission is ${lookup.admissionState}, not confirmed admitted`);
    }
    const expected = {
      runID: row.id, stepID: step.id, generation,
      assignmentID: lookup.assignmentID, attemptID: lookup.attemptID, worker,
    };
    const entry = fileStore.read(expected);
    if (!entry) throw fileNotFound();
    const verified = verifyFileEntry(entry, expected, step.output.label,
      detail => fileCorrupt(`for step "${step.id}" ${detail}`));
    return Object.freeze({
      runID: verified.runID,
      stepID: verified.stepID,
      generation: verified.generation,
      assignmentID: verified.assignmentID,
      attemptID: verified.attemptID,
      worker: verified.worker,
      label: verified.label,
      bytes: verified.bytes,
      sha256: verified.sha256,
      contentBase64: verified.contentBase64,
    });
  }

  // Checkpoint 8b: read-only decision handoff, metadata only and never an
  // approval. One owned SQLite BEGIN DEFERRED snapshot covers the run row,
  // the effective replacement generations, every effective claim/receipt and
  // the full step/dependency/file proof revalidation, so a writer on another
  // connection cannot produce a mixed view mid-evaluation. The snapshot is
  // always discarded with ROLLBACK: this path writes nothing at all.
  function readSnapshot(work) {
    let owned = false;
    try {
      owned = beginOwned(db, 'DEFERRED');
      const result = work();
      db.exec('ROLLBACK');
      owned = false;
      return result;
    } catch (error) {
      if (owned) rollback(db);
      throw error;
    }
  }

  // Every effective step must expose a currently admitted applied report with
  // its whole declared ancestry still current (and its exact immutable file
  // snapshot for file steps); the shared currentDependencyProof seam performs
  // exactly that revalidation with one cache per synchronous evaluation.
  // Anything missing, unadmitted, stale, late or replaced reads 'not_ready';
  // stored drift refuses; no approval is claimed anywhere.
  async function decisionCandidate(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotRunAction(input);
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    return readSnapshot(() => {
      const row = runRowById(db, sessionID, request.runID);
      if (!row) throw notFound();
      const validated = verifyStoredRun(row, filesEnabled);
      if (row.project_id !== scope.projectID) throw scopeUnverified(false);
      const replacements = loadReplacements(db, row, validated);
      // Fail closed on any inconsistent stored dispatch generation before a
      // readiness claim is considered.
      const { effective } = scanDispatchRows(db, row, validated, replacements);
      const cache = new Map();
      const outputs = [];
      for (const stepID of validated.stepOrder) {
        const qualified = currentDependencyProof(row, validated, stepID, cache, replacements);
        if (!qualified) return Object.freeze({ runID: row.id, state: 'not_ready' });
        const claim = effective.get(stepID)?.claim;
        if (!claim) return Object.freeze({ runID: row.id, state: 'not_ready' });
        // A crash can leave both receipt fields uncopied. The exact tracked
        // lookup can recover that case, but cannot override a conflicting or
        // partial receipt, or a row claiming to hold a receipt with no IDs.
        const uncopied = claim.assignment_id === null && claim.attempt_id === null && claim.state !== 'receipt';
        if (!uncopied && (claim.assignment_id !== qualified.proof.assignmentID ||
            claim.attempt_id !== qualified.proof.attemptID)) {
          return Object.freeze({ runID: row.id, state: 'not_ready' });
        }
        const replacement = replacements.get(stepID) ?? null;
        outputs.push(Object.freeze({
          stepID,
          generation: replacement ? REPLACEMENT_GENERATION : 1,
          worker: qualified.proof.worker,
          assignmentID: qualified.proof.assignmentID,
          attemptID: qualified.proof.attemptID,
          reportID: qualified.proof.reportID,
          reportSha256: qualified.proof.sha256,
          fileSha256: qualified.file ? qualified.file.sha256 : null,
        }));
      }
      return Object.freeze({
        runID: row.id,
        state: 'ready_for_decision',
        candidate: Object.freeze({
          runID: row.id,
          manager: row.manager_session,
          projectID: row.project_id,
          team: Object.freeze({ id: row.team_id, revision: row.team_revision, digest: row.team_digest }),
          workflow: Object.freeze({
            id: row.workflow_id, revision: row.workflow_revision, digest: row.workflow_digest,
          }),
          outputs: Object.freeze(outputs),
        }),
      });
    });
  }

  // Worker put projection: metadata only, no bytes echoed.
  function filePutProjection(entry) {
    return Object.freeze({
      runID: entry.runID,
      stepID: entry.stepID,
      generation: entry.generation,
      attemptID: entry.attemptID,
      worker: entry.worker,
      label: entry.label,
      bytes: entry.bytes,
      sha256: entry.sha256,
    });
  }

  return Object.freeze({ prepare, read, advance, replace, uploadFile, readFile, decisionCandidate });
}
