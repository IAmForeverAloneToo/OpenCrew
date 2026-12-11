import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { isSupervisorStageDirectory, isSupervisorStageMailbox } from '../stage-mailbox.js';
import { atPanelLocation, readExactSessionInfo } from '../crew-board.js';
import { isArchived } from '../peer-text.js';
import { createStageRunSupervisor } from './run-supervisor.js';

export const STAGE_OPT_IN_FILE = 'supervision-stage-opt-in.json';
const key = file => process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sessionID = /^ses_[A-Za-z0-9_-]{1,127}$/;
const runID = /^run_[a-z0-9-]{1,96}$/;

function plainFile(file) {
  const st = lstatSync(file, { bigint: true });
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || key(realpathSync(file)) !== key(file)) throw new Error('Unsafe supervision stage file.');
  return st;
}

export function readStageOptIn(directory, location) {
  if (!isSupervisorStageDirectory(directory)) return null;
  let doc, bytes, id;
  try {
    const marker = join(directory, STAGE_OPT_IN_FILE);
    if (plainFile(marker).size > 4096n) return null;
    bytes = readFileSync(marker);
    if (bytes.length > 4096) return null;
    doc = JSON.parse(bytes.toString('utf8'));
    id = plainFile(join(directory, 'mailbox.db'));
  } catch { return null; }
  if (!doc || Object.keys(doc).sort().join(',') !== 'directory,mailboxIdentity,manager,projectID,runID,version' || doc.version !== 1 ||
      typeof doc.manager !== 'string' || !sessionID.test(doc.manager) || typeof doc.runID !== 'string' || !runID.test(doc.runID) ||
      typeof doc.projectID !== 'string' || !doc.projectID || doc.projectID.length > 128 ||
      typeof doc.directory !== 'string' || !isAbsolute(doc.directory) || typeof location?.directory !== 'string' || !isAbsolute(location.directory) ||
      key(doc.directory) !== key(location.directory) || (location.project?.id && location.project.id !== doc.projectID) ||
      !doc.mailboxIdentity || Object.keys(doc.mailboxIdentity).sort().join(',') !== 'dev,ino' ||
      doc.mailboxIdentity.dev !== String(id.dev) || doc.mailboxIdentity.ino !== String(id.ino)) return null;
  return Object.freeze({ manager: doc.manager, runID: doc.runID, projectID: doc.projectID, digest: sha(bytes) });
}

const explanations = Object.freeze({
  'human-decision-required': 'Ready for your decision. No approval was recorded.',
  'no-confirmed-progress': 'No confirmed progress in the configured interval.',
  'step-needs-attention': 'A run step needs attention. Check its exact attempt and delivery state.',
  'partial-or-invalid-review-plan': 'An incomplete review round needs reconciliation. It will not be resent.',
  'automatic-action-already-attempted': 'An earlier automatic action needs reconciliation. It will not be repeated.',
  'run-needs-manual-reconciliation': 'This run needs manual reconciliation.',
  'invalid-author-plan': 'The original author plan could not be verified.',
  'partial-author-dispatch': 'The author round was only partially dispatched.',
  'review-source-pin-changed': 'The original report behind a review changed or became unavailable.',
  'ready-proof-unavailable': 'The run no longer has all required submission proofs.',
});

export async function attachStageSupervision({ directory, context, db, getSessionInfo, engine, assignmentAdapter, runMode }) {
  const location = context.location;
  if (!isSupervisorStageMailbox(db)) throw new Error('The supervision integration is for the dedicated stage only.');
  const database = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (key(database) !== key(join(directory, 'mailbox.db'))) throw new Error('The supervisor opt-in belongs to a different mailbox.');
  const bound = readStageOptIn(directory, location);
  if (!bound) return null;
  const managerMatches = info => info?.id === bound.manager && info.projectID === bound.projectID && !isArchived(info) && atPanelLocation(info, location);
  const verifyManager = async () => managerMatches(await readExactSessionInfo(getSessionInfo, bound.manager));
  const authorize = () => readStageOptIn(directory, location)?.digest === bound.digest;
  if (!await verifyManager() || !authorize()) return null;
  const stored = db.prepare('SELECT manager_session FROM crew_runs WHERE id=?').get(bound.runID);
  if (stored?.manager_session !== bound.manager) return null;
  const binding = { manager: bound.manager, runID: bound.runID };
  const supervisor = createStageRunSupervisor({ db, engine, assignmentAdapter, runMode, binding, authorize,
    authorizeManager: managerMatches, beforeTick: verifyManager });
  const loop = supervisor.start({ intervalMs: 1000 });
  // Handle failure immediately without converting it into an automatic retry.
  const stopped = loop.done.then(() => {}, () => {});
  let disposed = false;
  return Object.freeze({
    readNotes({ manager, runs }) {
      if (disposed || !authorize() || manager !== bound.manager || !runs.some(run => run.runID === bound.runID)) return [];
      const notes = supervisor.notices().slice(0, 5).filter(n => Object.hasOwn(explanations, n.code)).map(n => explanations[n.code]);
      return notes.length ? [`Supervisor history: ${notes.join(' ')}`] : [];
    },
    async dispose() { disposed = true; loop.stop().catch(() => {}); await stopped; },
  });
}
