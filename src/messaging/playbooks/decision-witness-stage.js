// Session Crew checkpoint 8b.2: the private, optional operator decision
// witness. This module wraps the trusted playbook stage attach function so
// that an already computed, manager-scoped "ready_for_decision" projection
// can carry one extra field: the operator decision proven by a detached,
// cryptographically signed receipt left by a separately held operator key.
//
// It grants no new authority inside OpenCode. There is no accept/decline
// tool, RPC, CLI, input field or stored decision write: the pinned Ed25519
// public key comes only from the trusted build wrapper, the receipt is read
// from one reserved sibling directory of the actual private stage mailbox,
// and a receipt is only ever consulted after the exact graph controller
// itself returned a ready candidate. The signing private key never exists
// in this runtime. Without a pinned key there is nothing to verify and the
// keyless default stage build keeps its exact bytes.
//
// Trust boundaries, honestly stated: verification proves only that the holder
// of the pinned key signed this precise decision for these pinned outputs
// (run, package manifest, physical mailbox, candidate digest). It does not
// distinguish a human from an agent with unrestricted same-user access, it
// is not a sandbox, and receipt retention, permissions and key hygiene are
// the operator's responsibility outside this process. The wrapper performs no
// writes at all; package and mailbox re-verification is read-only.
import { createPublicKey, KeyObject } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { types } from 'node:util';
import { readReleaseProfile, verifyManifestFiles } from '../release-profile.js';
import { isPlaybookStageDirectory } from '../stage-mailbox.js';
import { graphDecisionCandidateSha256 } from './decision-candidate.js';
import { MAX_DECISION_RECEIPT_BYTES, verifyDecisionReceipt } from './decision-receipt.js';

const RUN_TOOL = 'session_link_playbook_run';
const STAGE_PROFILE = 'playbook-stage';
const STAGE_MAILBOX_SCHEMA_VERSION = 2;
const RECEIPT_DIRECTORY = 'decision-receipts';
const RUN_ID = /^pbgraph_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const ED25519_SPKI_BYTES = 44;
// The witness module and both pure verification modules must be manifested
// package bytes: a receipt must never be judged by unqualified code.
const DECISION_MODULES = ['dist/playbooks/decision-witness-stage.js',
  'dist/playbooks/decision-receipt.js', 'dist/playbooks/decision-candidate.js'];

const AWAITING_RECEIPT = Object.freeze({ state: 'awaiting_receipt' });
const RECEIPT_UNVERIFIED = Object.freeze({ state: 'receipt_unverified' });

const pathKey = file => process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);

const isPlainFile = node => node.isFile() && !node.isSymbolicLink() && (node.nlink === 1 || node.nlink === 1n);

// Validates the pinned Ed25519 public key exactly once, at wrapper creation.
// Only a Node public KeyObject or a canonical unpadded base64url SPKI DER
// string is accepted, mirroring the strict contract inside decision-receipt.js
// (whose validator is intentionally not exported). The key never comes from
// any tool input, receipt or configuration read.
function pinnedPublicKey(key) {
  if (types.isProxy(key)) throw new TypeError('The pinned operator key must not be a proxy.');
  if (typeof key === 'string') {
    if (key.length === 0 || key.length > 59 || !BASE64URL.test(key)) {
      throw new TypeError('The pinned operator key must be canonical unpadded base64url for an Ed25519 SPKI public key.');
    }
    const der = Buffer.from(key, 'base64url');
    if (der.toString('base64url') !== key || der.length !== ED25519_SPKI_BYTES) {
      throw new TypeError('The pinned operator key must be unpadded base64url of Ed25519 SPKI DER bytes.');
    }
    let object;
    try {
      object = createPublicKey({ key: der, format: 'der', type: 'spki' });
    } catch {
      throw new TypeError('The pinned operator key is not a valid SPKI SubjectPublicKeyInfo.');
    }
    if (object.asymmetricKeyType !== 'ed25519') {
      throw new TypeError('The pinned operator key must be an Ed25519 public key.');
    }
    const canonical = object.export({ format: 'der', type: 'spki' });
    if (canonical.length !== der.length || !canonical.equals(der)) {
      throw new TypeError('The pinned operator key must be canonical Ed25519 SPKI DER.');
    }
    return object;
  }
  if (key instanceof KeyObject) {
    if (key.type !== 'public') throw new TypeError('The pinned operator key must be a public key.');
    if (key.asymmetricKeyType !== 'ed25519') throw new TypeError('The pinned operator key must be an Ed25519 public key.');
    return key;
  }
  throw new TypeError('The pinned operator key must be an Ed25519 public KeyObject or a canonical unpadded base64url SPKI DER string.');
}

// The running tree must be the exact qualified private playbook-stage package:
// a release manifest adjacent to this module's own dist directory, naming the
// playbook-stage profile with mailbox schema 2, listing the witness and both
// pure verification modules, with every manifested byte still matching. This
// is the same independent read the stage server performs; it never repairs.
function qualifiedSelfProfile() {
  const profile = readReleaseProfile();
  if (!profile) {
    throw new Error('The decision witness requires its qualified private playbook-stage package; this tree has no release manifest.');
  }
  if (profile.profile !== STAGE_PROFILE) {
    throw new Error('The decision witness is only available in the private playbook-stage profile.');
  }
  if (profile.mailboxSchemaVersion !== STAGE_MAILBOX_SCHEMA_VERSION) {
    throw new Error('The decision witness requires the private stage mailbox schema 2.');
  }
  const listed = new Set(profile.files.map(entry => entry.path.toLowerCase()));
  for (const modulePath of DECISION_MODULES) {
    if (!listed.has(modulePath)) {
      throw new Error(`The private stage manifest must include ${modulePath}.`);
    }
  }
  verifyManifestFiles(profile);
  return profile;
}

// The actual main database file of the live connection, from PRAGMA, never
// from a claimed path. Empty or in-memory mains have no usable file.
function mainFileOf(db) {
  if (db === null || typeof db !== 'object' || typeof db.prepare !== 'function') {
    throw new TypeError('The decision witness requires the live stage mailbox database connection.');
  }
  const rows = db.prepare('PRAGMA database_list').all();
  const main = Array.isArray(rows) ? rows.find(row => row !== null && typeof row === 'object' && row.name === 'main') : null;
  const file = main === null || main === undefined ? undefined : main.file;
  if (typeof file !== 'string' || file.length === 0) {
    throw new Error('The decision witness requires the actual file-backed stage mailbox main database.');
  }
  return file;
}

// Bind the exact physical stage mailbox at setup: the PRAGMA main file must
// be the canonical plain regular single-link mailbox.db inside a directory
// that passes the full private playbook stage fence, with stable physical
// {dev, ino} identity taken from bigint stats as canonical decimal strings.
function bindMailbox(db) {
  const file = mainFileOf(db);
  if (!isAbsolute(file)) {
    throw new Error('The decision witness requires an absolute stage mailbox file.');
  }
  if (basename(file) !== 'mailbox.db') {
    throw new Error('The decision witness requires the canonical mailbox.db of the private stage directory.');
  }
  const node = lstatSync(file);
  if (!isPlainFile(node) || pathKey(realpathSync(file)) !== pathKey(file)) {
    throw new Error('The stage mailbox must be a plain regular single-link file.');
  }
  const directory = dirname(file);
  if (!isPlaybookStageDirectory(directory)) {
    throw new Error('The decision witness requires a dedicated private playbook stage. No mailbox was bound.');
  }
  const stat = statSync(file, { bigint: true });
  if (stat.ino <= 0n) {
    throw new Error('The stage mailbox has no stable physical file identity.');
  }
  return { db, path: file, directory, identity: Object.freeze({ dev: stat.dev.toString(), ino: stat.ino.toString() }) };
}

// Re-verify the live connection and the bound physical mailbox before and
// after a receipt read: same PRAGMA main file path, still plain, and the
// same {dev, ino}. Any drift throws and is treated as an untrusted receipt.
function reverifyMailbox(bound) {
  const file = mainFileOf(bound.db);
  if (pathKey(file) !== pathKey(bound.path)) {
    throw new Error('The stage mailbox main file changed under the decision witness.');
  }
  if (!isPlainFile(lstatSync(file)) || pathKey(realpathSync(file)) !== pathKey(bound.path)) {
    throw new Error('The stage mailbox is no longer a plain regular single-link file.');
  }
  const stat = statSync(file, { bigint: true });
  if (stat.dev.toString() !== bound.identity.dev || stat.ino.toString() !== bound.identity.ino) {
    throw new Error('The stage mailbox physical identity changed under the decision witness.');
  }
}

function sameReceipt(left, right) {
  return !!right && isPlainFile(right) && left.dev === right.dev && left.ino === right.ino &&
    left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function readReceiptSnapshot(file, before) {
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW | constants.O_NONBLOCK));
  const descriptor = openSync(file, flags);
  try {
    if (!sameReceipt(before, fstatSync(descriptor, { bigint: true }))) return null;
    const buffer = Buffer.alloc(MAX_DECISION_RECEIPT_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(descriptor, buffer, total, buffer.length - total, total);
      if (!read) break;
      total += read;
    }
    if (total > MAX_DECISION_RECEIPT_BYTES || BigInt(total) !== before.size ||
        !sameReceipt(before, fstatSync(descriptor, { bigint: true })) ||
        !sameReceipt(before, lstatSync(file, { bigint: true, throwIfNoEntry: false })) ||
        pathKey(realpathSync(file)) !== pathKey(file)) return null;
    return buffer.subarray(0, total);
  } finally { closeSync(descriptor); }
}

// Consult exactly one reserved receipt for one exact run. The path is fixed:
// <actual stage directory>/decision-receipts/<validated runID>.json, nothing
// else, with no traversal (the runID is re-validated against the graph run
// pattern before any path is built). A missing receipt is awaiting_receipt;
// anything malformed, linked, aliased, oversized, unstable across the read, or
// cryptographically unproven is receipt_unverified. No raw receipt bytes are
// returned and nothing is written. The package and mailbox are re-qualified
// for every consult, so a decision never rests on stale startup state.
function consultOperatorReceipt(bound, pinned, packageSha256, runID, candidate) {
  try {
    const profile = qualifiedSelfProfile();
    if (profile.manifestSha256 !== packageSha256) return RECEIPT_UNVERIFIED;
    reverifyMailbox(bound);
    const receiptDirectory = join(bound.directory, RECEIPT_DIRECTORY);
    const directoryNode = lstatSync(receiptDirectory, { throwIfNoEntry: false });
    if (!directoryNode) return AWAITING_RECEIPT;
    if (!directoryNode.isDirectory() || directoryNode.isSymbolicLink() ||
        pathKey(realpathSync(receiptDirectory)) !== pathKey(receiptDirectory)) return RECEIPT_UNVERIFIED;
    const receiptPath = join(receiptDirectory, `${runID}.json`);
    const before = lstatSync(receiptPath, { bigint: true, throwIfNoEntry: false });
    if (!before) return AWAITING_RECEIPT;
    if (!isPlainFile(before) || before.size > MAX_DECISION_RECEIPT_BYTES) return RECEIPT_UNVERIFIED;
    if (pathKey(realpathSync(receiptPath)) !== pathKey(receiptPath)) return RECEIPT_UNVERIFIED;
    const bytes = readReceiptSnapshot(receiptPath, before);
    if (!bytes) return RECEIPT_UNVERIFIED;
    reverifyMailbox(bound);
    // The candidate digest is recomputed from the exact scoped readiness the
    // graph just returned; the run, package, mailbox identity and clock are
    // never taken from the receipt or from any tool input.
    const candidateSha256 = graphDecisionCandidateSha256(candidate);
    const receipt = verifyDecisionReceipt(bytes, {
      publicKey: pinned,
      expected: {
        runID,
        packageSha256,
        mailboxIdentity: bound.identity,
        candidateSha256,
      },
      now: Date.now(),
    });
    return Object.freeze({
      state: receipt.decision === 'accept' ? 'accepted' : 'declined',
      decisionID: receipt.decisionID,
      decidedAt: receipt.decidedAt,
    });
  } catch {
    return RECEIPT_UNVERIFIED;
  }
}

// Defensive read of the action discriminator from the host input: own data
// property only, no getters, no proxies. The underlying tool still performs
// its own strict validation; this only decides whether augmentation applies.
function readOwnAction(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input) || types.isProxy(input)) return null;
  try {
    const field = Object.getOwnPropertyDescriptor(input, 'action');
    if (!field || !field.enumerable || !Object.hasOwn(field, 'value')) return null;
    return typeof field.value === 'string' ? field.value : null;
  } catch {
    return null;
  }
}

// Wraps only the existing run tool's execute. The base result is computed
// first and preserved byte-for-byte for every action except a decision that
// the exact graph controller itself answered with a ready candidate. A
// not-ready result, any other action, a thrown scope refusal, or a result
// that does not carry the exact expected shape passes through untouched and
// never consults a receipt.
function wrapRunToolExecute(baseExecute, bound, pinned, packageSha256) {
  return async function execute(input, call) {
    const action = readOwnAction(input);
    const base = await baseExecute(input, call);
    if (action !== 'decision' || base === null || typeof base !== 'object' || Array.isArray(base)) return base;
    const content = base.content;
    if (typeof content !== 'string') return base;
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      return base;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || types.isProxy(parsed) ||
        parsed.state !== 'ready_for_decision' || typeof parsed.runID !== 'string' || !RUN_ID.test(parsed.runID) ||
        parsed.candidate === null || typeof parsed.candidate !== 'object' || Array.isArray(parsed.candidate)) {
      return base;
    }
    const operatorDecision = parsed.candidate.runID === parsed.runID
      ? consultOperatorReceipt(bound, pinned, packageSha256, parsed.runID, parsed.candidate)
      : RECEIPT_UNVERIFIED;
    return { content: JSON.stringify({ ...parsed, operatorDecision }) };
  };
}

// Wraps the trusted playbook stage attach. The pin is validated once at
// creation; every attach then independently re-qualifies the running package
// and binds the actual physical stage mailbox before the underlying attach
// is allowed to build its tools, so a denied optional startup fails closed.
// The returned tool array is a fresh frozen array: only the existing run
// tool's execute is replaced, every other tool descriptor passes through by
// identity, and no new tool, RPC or CLI surface is added.
export function withPlaybookDecisionWitness(attachPlaybookStage, publicKey) {
  if (typeof attachPlaybookStage !== 'function' || types.isProxy(attachPlaybookStage)) {
    throw new TypeError('withPlaybookDecisionWitness requires the trusted playbook stage attach function.');
  }
  const pinned = pinnedPublicKey(publicKey);
  return function attach(args) {
    if (args === null || typeof args !== 'object' || Array.isArray(args) || types.isProxy(args)) {
      throw new TypeError('The playbook stage attach requires its trusted argument record.');
    }
    const profile = qualifiedSelfProfile();
    const bound = bindMailbox(args.db);
    const tools = attachPlaybookStage(args);
    if (!Array.isArray(tools)) {
      throw new TypeError('The playbook stage attach must return its frozen tool array.');
    }
    const index = tools.findIndex(tool => tool !== null && typeof tool === 'object' && tool.name === RUN_TOOL);
    if (index === -1) {
      throw new Error('The playbook stage attach must provide the playbook run tool.');
    }
    const runTool = tools[index];
    if (typeof runTool.execute !== 'function') {
      throw new TypeError('The playbook run tool must expose its execute function.');
    }
    const wrapped = Object.freeze({ ...runTool, execute: wrapRunToolExecute(runTool.execute, bound, pinned, profile.manifestSha256) });
    return Object.freeze([...tools.slice(0, index), wrapped, ...tools.slice(index + 1)]);
  };
}
