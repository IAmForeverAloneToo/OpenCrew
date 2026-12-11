// Production supervision host: the private integration seam for the
// supervision-release profile. All authority inputs come from the verified
// startup adapter (release trust pin, verified mailbox callback, host session
// reader); this module never accepts an operator, signer or mailbox identity
// from tool, RPC or GUI input.
//
// Default inert: with an absent or unprovable signed grant the host only polls
// read-only and performs no write, DDL or mail. A valid grant is picked up
// without a reload; a revoked, expired, rotated or paused one stops new work
// without ever replaying an uncertain logical phase, and the retained
// supervisor records are kept factually separate from authority.
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readExactSessionInfo } from '../crew-board.js';
import { createSupervisionGrantAuthority } from './authority.js';
import { readLocalSupervisionGrant } from './grant-file.js';
import { createProductionRunSupervisor, readSupervisorNotices } from './run-supervisor.js';

const noticesCap = 5;
const runsCap = 20;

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

function readInterval(value, fallback) {
  const interval = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(interval) || interval < 100 || interval > 600_000) {
    throw new Error('Production supervision intervals must be integers from 100 to 600000 milliseconds.');
  }
  return interval;
}

export async function attachProductionSupervision(options) {
  const { directory, context, db, getSessionInfo, engine, assignmentAdapter, runMode, release, isVerifiedMailbox } = options ?? {};
  // The exact verified host location project ID is a hard requirement: no
  // directory-only binding can scope a production grant.
  const projectID = context?.location?.project?.id;
  if (typeof projectID !== 'string' || !projectID.trim()) {
    throw new Error('Production supervision requires the host location\'s verified project ID.');
  }
  if (typeof directory !== 'string' || !isAbsolute(directory)) {
    throw new Error('Production supervision requires the exact verified data directory.');
  }
  if (typeof isVerifiedMailbox !== 'function') {
    throw new Error('Production supervision requires the verified mailbox callback.');
  }
  if (typeof getSessionInfo !== 'function') {
    throw new Error('Production supervision requires the host session reader.');
  }
  const pollIntervalMs = readInterval(options.pollIntervalMs, 1000);
  const supervisorIntervalMs = readInterval(options.supervisorIntervalMs, 1000);

  const authority = createSupervisionGrantAuthority({ db, assignmentAdapter, runMode, release,
    location: context.location, readGrantBytes: () => readLocalSupervisionGrant(directory) });

  let active = null;
  let disposed = false;
  const stopActive = async () => {
    const current = active;
    active = null;
    if (!current) return;
    try { current.loop.stop(); } catch { /* stop is best effort; the loop never replays. */ }
    await current.stopped;
  };

  const pollOnce = async () => {
    // Preliminary, directory-bound grant inspection: bounded, read-only, and
    // inert when the grant is absent or invalid. No manager is woken, no
    // public state is mutated and no native manager is trusted yet.
    const preliminary = authority.readCurrent();
    if (!preliminary) { await stopActive(); return; }
    if (active) {
      // A failed read can stop a loop without changing the grant. Retire it
      // and re-prove authority on the next poll, never wait on a running loop
      // here or the poller could miss revocation and disposal.
      if (active.seal !== preliminary.seal || active.needsRecheck) await stopActive();
      return;
    }
    // Acquire the exact native manager after reading the grant, before
    // starting the supervisor. The plan-only read above is not a dispatch
    // identity; the confirmed one below is freshly read from the host.
    const native = await readExactSessionInfo(getSessionInfo, preliminary.payload.manager);
    if (disposed || controller.signal.aborted) return;
    const confirmed = authority.readCurrent({ nativeManager: native });
    if (!confirmed || confirmed.seal !== preliminary.seal) return;
    if (disposed || controller.signal.aborted) return;
    try {
      const supervisor = createProductionRunSupervisor({ db, engine, assignmentAdapter, runMode,
        binding: { manager: confirmed.payload.manager, runID: confirmed.payload.runID },
        authority, isVerifiedMailbox, grantSeal: confirmed.seal, getSessionInfo });
      const loop = supervisor.start({ intervalMs: supervisorIntervalMs });
      const attached = { seal: confirmed.seal, loop, needsRecheck: false };
      attached.stopped = loop.done.then(
        result => { attached.needsRecheck = result?.state === 'stopped'; },
        () => { attached.needsRecheck = true; },
      );
      active = attached;
    } catch { /* An unprovable binding or invalid catalog stays inert; the next poll re-proves it. */ }
  };

  const controller = new AbortController();
  const pollLoop = (async () => {
    while (!controller.signal.aborted) {
      try { await pollOnce(); } catch { /* The poll itself never confers authority. */ }
      try { await delay(pollIntervalMs, { signal: controller.signal }); }
      catch (error) { if (error?.name !== 'AbortError') throw error; }
    }
  })();
  const settled = pollLoop.then(() => {}, () => {});

  function readNotes({ manager, runs } = {}) {
    // Allowlisted, passive notice read. Reading retained records is factual
    // only: it confers no control, wakes nobody and mutates nothing.
    if (disposed || typeof manager !== 'string' || !manager || !Array.isArray(runs)) return [];
    const notes = [];
    for (const run of runs.slice(0, runsCap)) {
      const runID = run?.runID;
      if (typeof runID !== 'string' || !runID) continue;
      for (const note of readSupervisorNotices(db, { manager, runID }).slice(0, noticesCap)) {
        if (Object.hasOwn(explanations, note.code) && !notes.includes(explanations[note.code])) notes.push(explanations[note.code]);
      }
      if (notes.length >= noticesCap) break;
    }
    return notes.length ? [`Supervisor history: ${notes.slice(0, noticesCap).join(' ')}`] : [];
  }

  return Object.freeze({
    readNotes,
    async dispose() {
      if (disposed) return;
      disposed = true;
      controller.abort();
      await settled;
      await stopActive();
    },
  });
}
