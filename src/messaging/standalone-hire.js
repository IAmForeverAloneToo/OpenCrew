import { atWorkerLocation, confirmWorkerSession, planWorkerPlacement, workerPermissionRules } from './worker-placement.js';
import { setTimeout as delay } from 'node:timers/promises';

async function waitForSessionState(session, workerID, matches) {
  const deadline = performance.now() + 8_000;
  let observed;
  do {
    observed = await session.get({ sessionID: workerID });
    if (matches(observed) || performance.now() >= deadline) return observed;
    await delay(50);
  } while (true);
}

// Depend on the native create/move APIs rather than rewriting OpenCode state.
// No mission is sent and no roster record is claimed until placement is read back.
export async function createStandaloneWorker(session, { caller, manager, directory, title, agent, model, verifiedPermissions, record, log }) {
  const placement = planWorkerPlacement(manager, directory);
  const permissions = verifiedPermissions ?? workerPermissionRules(caller, manager);
  if (!atWorkerLocation(caller, placement) && typeof session.move !== 'function') {
    throw new Error('This OpenCode host cannot place a worker in the designated manager’s location.');
  }
  let workerID;
  try {
    const created = await session.create({ title, agent, ...(model ? { model } : {}), ...(permissions.length ? { permissions } : {}) });
    workerID = created?.id;
    if (!workerID) throw new Error('OpenCode did not return a worker session ID.');
    const needsMove = !atWorkerLocation(created, placement);
    if (needsMove) {
      // OpenCode 2.2.5 binds plugin-side create to the calling Location. Move
      // only to the *already existing manager* directory, never an output folder.
      await session.move({ sessionID: workerID, directory: placement.directory, delivery: 'steer' });
    }
    // Move admission is asynchronous even for a brand-new idle session.
    const observed = needsMove
      ? await waitForSessionState(session, workerID, info => atWorkerLocation(info, placement))
      : await session.get({ sessionID: workerID });
    confirmWorkerSession(observed, placement, permissions);
    if (observed.agent !== agent || (model && (observed.model?.id !== model.id ||
        observed.model?.providerID !== model.providerID ||
        (observed.model?.variant ?? 'default') !== (model.variant ?? 'default')))) {
      throw new Error('OpenCode did not retain the requested worker agent or model.');
    }
    if (!record(workerID, placement)) {
      throw Object.assign(new Error('Another hire already took this worker name.'), { code: 'name_taken' });
    }
    return { workerID, placement };
  } catch (error) {
    if (!workerID) throw error;
    // A session was created, so this is a host-side placement failure, not
    // bad input. hireFailure tells the tool to answer briefly and not invite
    // a retry, which would only leave more archived sessions behind.
    const code = error?.code ?? 'placement_failed';
    // This session has received no mission. Hide the unstarted session if the
    // host supports archiving; never delete it or claim rollback without proof.
    try {
      await session.update({ sessionID: workerID, archived: true });
      const check = await waitForSessionState(session, workerID, info => Boolean(info?.time?.archived));
      if (!check?.time?.archived) throw new Error('archive read-back did not confirm');
    } catch (archiveError) {
      log?.(`could not archive unstarted worker ${workerID}: ${archiveError.message ?? archiveError}`);
      throw Object.assign(new Error(`${error.message ?? error} Unstarted session ${workerID} could not be confirmed archived; no mission was sent.`),
        { code, hireFailure: true, workerID, archived: false, detail: String(error?.message ?? error) });
    }
    throw Object.assign(new Error(`${error.message ?? error} Unstarted session ${workerID} was archived; no mission was sent.`),
      { code, hireFailure: true, workerID, archived: true, detail: String(error?.message ?? error) });
  }
}
