import { attachPlaybookStage } from '../playbooks/stage-host.js';
import { createOrganizationGoals, getOrganizationGoalAuthorization } from './goals.js';
import { createOrganizationGoalTool, createOrganizationQueueTool, makeOrganizationScope } from './host-tools.js';
import { createOrganizationQueue } from './queue.js';
import { createOrganizationBudget, projectHasOrganizationBudget } from './budget.js';

const FIXTURE_BUDGET = Object.freeze({ limitUnits: 10, estimateUnits: 7 });

// This entry is only built in the explicit organization fixture, and only
// invoked by the existing private playbook fence in core.setup.
export function attachOrganizationStage(args, { qualifyBudget = false, captureQueue } = {}) {
  if (typeof qualifyBudget !== 'boolean') throw new TypeError('Organization stage budget qualification switch must be boolean.');
  if (captureQueue !== undefined && typeof captureQueue !== 'function') throw new TypeError('Expected a trusted stage callback.');
  const authority = makeOrganizationScope({ getSessionInfo: args.getSessionInfo, location: args.context.location });
  const { scope, allowSession } = authority;
  const maxSlots = qualifyBudget ? 2 : 1;
  const hasBudget = projectHasOrganizationBudget(args.db, scope.projectID);
  const hasSlotTable = args.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='crew_org_queue_slot_policy'").get();
  const existingSlots = hasSlotTable ? args.db.prepare('SELECT max_slots FROM main.crew_org_queue_slot_policy WHERE project_id=?').get(scope.projectID) : null;
  // Stage variants are not a migration path. Refuse an incompatible existing
  // project before bootstrapping its budget or enabling unbudgeted dispatch.
  if ((hasBudget && !qualifyBudget) || (existingSlots && (existingSlots.max_slots !== maxSlots || hasBudget !== qualifyBudget))) {
    throw new Error('The organization stage cannot change an existing project between budget qualification variants.');
  }
  const base = attachPlaybookStage(args);
  const goals = createOrganizationGoals({ scope, allowSession, db: args.db, initialize: true });
  const budget = qualifyBudget ? createOrganizationBudget({
    db: args.db, projectID: scope.projectID, lookupAssignment: args.assignmentAdapter.lookup, initialize: true,
    ...FIXTURE_BUDGET,
  }) : null;
  const queue = createOrganizationQueue({
    ...authority, db: args.db, authorizeGoal: getOrganizationGoalAuthorization(goals),
    assignmentAdapter: args.assignmentAdapter, runMode: args.runMode, maxSlots, initialize: true,
    ...(budget ? { budget } : {}),
  });
  captureQueue?.(queue, scope);
  return Object.freeze([...base, createOrganizationGoalTool(goals), createOrganizationQueueTool(queue)]);
}
