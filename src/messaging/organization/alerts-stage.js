import { types } from 'node:util';
import { createOrganizationAlerts } from './alerts.js';
import { createOrganizationGoals, getOrganizationGoalAuthorization } from './goals.js';
import { makeOrganizationScope } from './host-tools.js';
import { attachOrganizationStage } from './stage-host.js';
import { ManagerControlError } from '../manager-controls.js';

// The private fixture has a deliberately short threshold. No tool can set it.
const STALL_MS = 250;

function plain(value) {
  return value !== null && typeof value === 'object' && !types.isProxy(value) && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function data(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Expected an own data property for queue alerts.');
  return descriptor.value;
}

export function createOrganizationAlertTool(alerts) {
  if (!plain(alerts) || typeof data(alerts, 'inspect') !== 'function' || typeof data(alerts, 'read') !== 'function') {
    throw new TypeError('Queue alert tool requires a trusted controller.');
  }
  return Object.freeze({
    name: 'session_link_queue_alert',
    description: 'Read the existing passive notice for your claimed queue job, or inspect that one job. Does not send or change work.',
    input: {
      type: 'object', additionalProperties: false, required: ['action','goal_id','job_id'],
      properties: {action: {type:'string', enum:['inspect','read']}, goal_id:{type:'string'}, job_id:{type:'string'}},
    },
    async execute(input, call) {
      const actor = plain(call) ? data(call, 'sessionID') : undefined;
      if (typeof actor !== 'string') throw new ManagerControlError('Queue alerts require an exact native caller session.');
      const keys = plain(input) ? Reflect.ownKeys(input) : [];
      if (keys.length !== 3 || keys.some(key => !['action','goal_id','job_id'].includes(key))) {
        throw new ManagerControlError('Queue alerts require only action, goal_id and job_id.');
      }
      const action = data(input, 'action');
      const goal_id = data(input, 'goal_id');
      const job_id = data(input, 'job_id');
      if (!['inspect','read'].includes(action) || typeof goal_id !== 'string' || typeof job_id !== 'string') {
        throw new ManagerControlError('Queue alerts require a supported action and exact goal and job IDs.');
      }
      return { content: JSON.stringify(await alerts[action](Object.freeze({goal_id,job_id}),actor) ?? null) };
    },
  });
}

export function makeAlertWorkerInspector(getSessionInfo, verifyManagerInfo) {
  return async ({worker, since}) => {
    if (!Number.isSafeInteger(since) || since < 1) return 'unknown';
    try {
      const pending = getSessionInfo(worker);
      if (types.isProxy(pending)) return 'unknown';
      const info = types.isPromise(pending) ? await pending : pending;
      if (!verifyManagerInfo(info,worker)) return 'unknown';
      const time = data(info,'time');
      if (!plain(time)) return 'unknown';
      const idle = data(time,'idle');
      const busy = data(time,'busy');
      if ((idle != null && (!Number.isSafeInteger(idle) || idle < 1)) ||
          (busy != null && (!Number.isSafeInteger(busy) || busy < 1))) return 'unknown';
      if (busy != null && (idle == null || busy > idle)) return 'running';
      if (idle != null && idle >= since && (busy == null || idle > busy)) return 'idle';
    } catch { /* No native status proof. */ }
    return 'unknown';
  };
}

export function attachOrganizationAlertsStage(args, options) {
  const base = attachOrganizationStage(args, options);
  const {scope,allowSession,verifyManagerInfo}=makeOrganizationScope({getSessionInfo:args.getSessionInfo,location:args.context.location});
  const goals=createOrganizationGoals({db:args.db,scope,allowSession});
  const alerts=createOrganizationAlerts({db:args.db,scope,allowSession,authorizeGoal:getOrganizationGoalAuthorization(goals),
    lookupAssignment:args.assignmentAdapter.lookup,inspectWorker:makeAlertWorkerInspector(args.getSessionInfo,verifyManagerInfo),
    stallMs:STALL_MS,initialize:true});
  return Object.freeze([...base,createOrganizationAlertTool(alerts)]);
}
