import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { atPanelLocation } from '../crew-board.js';
import { isArchived } from '../peer-text.js';
import { readSupervisionAuthorPlan } from './author-plan.js';
import { canonicalGrantPayload, parseSignedGrant } from './grant.js';

const pathKey = dir => process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
const absoluteDirectory = dir => typeof dir === 'string' && isAbsolute(dir) &&
  (process.platform !== 'win32' || /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/.test(dir));

function withinReadSnapshot(db, f) {
  if (db.isTransaction) return f();
  db.exec('BEGIN DEFERRED');
  try {
    const out = f();
    db.exec('COMMIT');
    return out;
  } catch (error) {
    try { if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
    throw error;
  }
}

function matchesTrustedManager(native, scope) {
  return native?.id === scope.manager && !isArchived(native) && native.projectID === scope.projectID && absoluteDirectory(native.location?.directory ?? native.directory) &&
    atPanelLocation(native, { directory: scope.directory });
}

// Read the verified native manager supplied by the operator adapter, not a
// manager/location/identity JSON form. No key is needed to prepare a draft.
export function draftSupervisionGrant({ db, assignmentAdapter, runMode, release, nativeManager, runID, now, durationMs }) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > 86_400_000 ||
      !nativeManager || isArchived(nativeManager) || !nativeManager.projectID || !absoluteDirectory(nativeManager.location?.directory)) return null;
  return withinReadSnapshot(db, () => {
    const mode = runMode.read();
    if (mode.mode !== 'active') return null;
    const authorPlan = readSupervisionAuthorPlan({ db, assignmentAdapter, manager: nativeManager.id, runID, forEnrollment: true });
    if (!authorPlan) return null;
    const bytes = canonicalGrantPayload({ version: 1, purpose: 'opencrew/fixed-review-v1', grantID: randomUUID(),
      packageSha256: release.packageSha256, mailboxIdentity: release.mailboxIdentity, epoch: mode.epoch,
      runID, manager: nativeManager.id, projectID: nativeManager.projectID, directory: nativeManager.location.directory,
      authorDigest: authorPlan.authorDigest, issuedAt: now, expiresAt: now + durationMs });
    return Object.freeze({ bytes, slots: authorPlan.slots });
  });
}

/**
 * Private runtime authority. All release, key and mailbox identity inputs come
 * from the verified startup adapter. The file reader is owned by the host;
 * there is no tool, registry or RPC enrolment input. The adapter can repeat
 * these synchronous checks inside the guarded assignment transaction.
 */
export function createSupervisionGrantAuthority({ db, assignmentAdapter, runMode, release, location, readGrantBytes, clock = Date.now }) {
  const { packageSha256, publicKey, mailboxIdentity: { dev, ino } } = release;
  const directory = location?.directory, projectID = location?.project?.id;
  if (!absoluteDirectory(directory) || typeof readGrantBytes !== 'function' || typeof clock !== 'function') throw new Error('Invalid supervisor authority context.');
  if (typeof projectID !== 'string' || !projectID.trim()) throw new Error('Supervisor authority requires the host location\'s verified project ID.');

  const readCurrent = ({ nativeManager } = {}) => {
    try {
      const bytes = readGrantBytes();
      if (!bytes) return null;
      const payload = parseSignedGrant(bytes, { publicKey, now: clock() });
      if (payload.packageSha256 !== packageSha256 || payload.mailboxIdentity.dev !== dev || payload.mailboxIdentity.ino !== ino ||
          !absoluteDirectory(payload.directory) || pathKey(payload.directory) !== pathKey(directory) || payload.projectID !== projectID ||
          (nativeManager !== undefined && !matchesTrustedManager(nativeManager, payload))) return null;
      return withinReadSnapshot(db, () => {
        const mode = runMode.read();
        if (mode.mode !== 'active' || mode.epoch !== payload.epoch) return null;
        const plan = readSupervisionAuthorPlan({ db, assignmentAdapter, manager: payload.manager, runID: payload.runID });
        if (!plan || plan.authorDigest !== payload.authorDigest) return null;
        return Object.freeze({ payload, seal: createHash('sha256').update(bytes).digest('hex') });
      });
    } catch { return null; } // Missing or unprovable authority never grants.
  };
  return Object.freeze({ readCurrent });
}
