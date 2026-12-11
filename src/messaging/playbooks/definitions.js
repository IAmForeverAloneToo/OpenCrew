// Pure team/workflow definition normalization and plan compilation.
//
// This module has no I/O, database, host, provider or dispatch access. It
// accepts only bounded plain data, preserves accepted instruction bytes, and
// returns fresh deeply frozen canonical values. Callers still own all authority
// and execution decisions.

import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';

const MAX_LABEL_CHARS = 120;
const MAX_ROLES = 16;
const MAX_STEPS = 48;
const MAX_DEPENDENCIES = 47;
const MAX_INSTRUCTION_BYTES = 8 * 1024;
const MAX_DEFINITION_BYTES = 64 * 1024;
const MAX_SELECTOR_CHARS = 128;
const MAX_EFFORT_CHARS = 32;
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const ROLE_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STEP_KINDS = new Set(['work', 'review']);
const OUTPUT_KINDS = new Set(['text', 'file']);

const TEAM_KEYS = ['label', 'roles'];
const ROLE_KEYS = ['id', 'agent', 'model'];
const MODEL_KEYS = ['providerID', 'id', 'effort'];
const WORKFLOW_KEYS = ['label', 'steps', 'acceptance'];
const STEP_KEYS = ['id', 'role', 'kind', 'instructions', 'dependsOn', 'output'];
const OUTPUT_KEYS = ['kind', 'label'];

function reject(message) {
  throw new ManagerControlError(message);
}

function assertUnicode(value, label) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) reject(`${label} contains a lone UTF-16 surrogate.`);
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      reject(`${label} contains a lone UTF-16 surrogate.`);
    }
  }
}

function readPlainRecord(value, allowed, label) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) {
    reject(`${label} must be a plain object.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    reject(`${label} must be a plain object, not a class instance or exotic object.`);
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length > allowed.length + 4) reject(`${label} has too many properties.`);
  if (ownKeys.some(key => typeof key === 'symbol')) reject(`${label} must not contain symbol properties.`);
  const own = Object.create(null);
  for (const key of ownKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) reject(`${label} has an unreadable property "${key}".`);
    if (!Object.hasOwn(descriptor, 'value')) reject(`${label}.${key} must be plain data, not an accessor.`);
    if (!descriptor.enumerable) reject(`${label}.${key} must be an enumerable plain data property.`);
    if (!allowed.includes(key)) reject(`${label} has unsupported property "${key}".`);
    own[key] = descriptor.value;
  }
  return own;
}

function readPlainArray(value, label, { max, min = 0 } = {}) {
  if (types.isProxy(value) || !Array.isArray(value)) reject(`${label} must be a plain array.`);
  if (Object.getPrototypeOf(value) !== Array.prototype) reject(`${label} must be a plain array.`);
  if (value.length > max) reject(`${label} must contain at most ${max} entries.`);
  if (value.length < min) reject(`${label} must contain at least ${min} entries.`);
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length > value.length + 1) reject(`${label} must not contain named properties or symbol properties.`);
  if (ownKeys.some(key => typeof key === 'symbol')) reject(`${label} must not contain symbol properties.`);
  const out = [];
  for (const key of ownKeys) {
    if (key === 'length') continue;
    if (!/^(?:0|[1-9][0-9]*)$/.test(key)) reject(`${label} must not contain named properties.`);
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= value.length) {
      reject(`${label} has an invalid array index.`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
      reject(`${label}[${key}] must be an enumerable plain data entry.`);
    }
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) reject(`${label} must not contain array holes.`);
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
      reject(`${label}[${index}] must be an enumerable plain data entry.`);
    }
    out.push(descriptor.value);
  }
  return out;
}

function readLabel(value, label) {
  if (typeof value !== 'string') reject(`${label} must be a string.`);
  if (value.length > 4096) reject(`${label} is too long.`);
  assertUnicode(value, label);
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) reject(`${label} must be a single line without control characters.`);
  const trimmed = value.trim();
  if (!trimmed) reject(`${label} must not be empty.`);
  if (trimmed.length > MAX_LABEL_CHARS) reject(`${label} must be at most ${MAX_LABEL_CHARS} characters.`);
  return trimmed;
}

function readIdentifier(value, label, pattern) {
  if (typeof value !== 'string') reject(`${label} must be a string.`);
  if (RESERVED_IDS.has(value)) reject(`${label} uses a reserved identifier.`);
  if (!pattern.test(value)) reject(`${label} is not a valid identifier.`);
  return value;
}

function readRoleID(value, label) {
  return readIdentifier(value, label, ROLE_ID);
}

function readStepReference(value, label) {
  return readIdentifier(value, label, ROLE_ID);
}

function readAgent(value, label) {
  if (typeof value !== 'string') reject(`${label} must be a string.`);
  if (value.length > 1024) reject(`${label} is too long.`);
  assertUnicode(value, label);
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) reject(`${label} must be a single-line agent identifier without control characters.`);
  const trimmed = value.trim();
  if (!AGENT_ID.test(trimmed)) reject(`${label} must be a trimmed agent identifier.`);
  return trimmed;
}

function readSelector(value, label, max) {
  if (typeof value !== 'string') reject(`${label} must be a string.`);
  if (!value || value.length > max) reject(`${label} must be a non-empty string of at most ${max} characters.`);
  assertUnicode(value, label);
  if (/[\s\u0000-\u001f\u007f]/.test(value)) reject(`${label} must not contain whitespace or control characters.`);
  return value;
}

function readModel(value, label) {
  const record = readPlainRecord(value, MODEL_KEYS, label);
  if (!Object.hasOwn(record, 'providerID')) reject(`${label}.providerID is required.`);
  if (!Object.hasOwn(record, 'id')) reject(`${label}.id is required.`);
  const model = {
    providerID: readSelector(record.providerID, `${label}.providerID`, MAX_SELECTOR_CHARS),
    id: readSelector(record.id, `${label}.id`, MAX_SELECTOR_CHARS),
  };
  if (Object.hasOwn(record, 'effort')) {
    model.effort = readSelector(record.effort, `${label}.effort`, MAX_EFFORT_CHARS);
  }
  return model;
}

function readOutput(value, label) {
  const record = readPlainRecord(value, OUTPUT_KEYS, label);
  if (!Object.hasOwn(record, 'kind')) reject(`${label}.kind is required.`);
  if (!Object.hasOwn(record, 'label')) reject(`${label}.label is required.`);
  if (typeof record.kind !== 'string' || !OUTPUT_KINDS.has(record.kind)) {
    reject(`${label}.kind must be "text" or "file".`);
  }
  const outputLabel = readLabel(record.label, `${label}.label`);
  if (/[\\/:]/.test(outputLabel) || outputLabel === '.' || outputLabel === '..' || outputLabel.split('/').includes('..')) {
    reject(`${label}.label must be a logical label, not a path.`);
  }
  return { kind: record.kind, label: outputLabel };
}

function readInstruction(value, label) {
  if (typeof value !== 'string') reject(`${label} must be a string.`);
  if (!value) reject(`${label} must not be empty.`);
  if (value.length > MAX_INSTRUCTION_BYTES || Buffer.byteLength(value, 'utf8') > MAX_INSTRUCTION_BYTES) {
    reject(`${label} must be at most ${MAX_INSTRUCTION_BYTES} UTF-8 bytes.`);
  }
  assertUnicode(value, label);
  return value;
}

function deepFreeze(value) {
  if (Array.isArray(value)) {
    for (const entry of value) deepFreeze(entry);
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

function enforceDefinitionSize(value, label) {
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    reject(`${label} could not be serialized as plain JSON: ${error?.message ?? error}`);
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_DEFINITION_BYTES) {
    reject(`${label} must be at most ${MAX_DEFINITION_BYTES} UTF-8 bytes as canonical JSON.`);
  }
}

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
        if (!byID.has(dependency)) reject(`step "${step.id}" depends on missing step "${dependency}".`);
        if (!emitted.has(dependency)) { ready = false; break; }
      }
      if (ready) { selected = step; break; }
    }
    if (!selected) {
      const remaining = steps.filter(step => !emitted.has(step.id)).map(step => step.id);
      reject(`workflow dependencies contain a cycle among: ${remaining.join(', ')}.`);
    }
    emitted.add(selected.id);
    order.push(selected.id);
  }
  return order;
}

export function normalizeTeam(input) {
  const record = readPlainRecord(input, TEAM_KEYS, 'team');
  if (!Object.hasOwn(record, 'label')) reject('team.label is required.');
  if (!Object.hasOwn(record, 'roles')) reject('team.roles is required.');
  const label = readLabel(record.label, 'team.label');
  const rawRoles = readPlainArray(record.roles, 'team.roles', { max: MAX_ROLES, min: 1 });
  const seen = new Set();
  const roles = rawRoles.map((entry, index) => {
    const roleLabel = `team.roles[${index}]`;
    const role = readPlainRecord(entry, ROLE_KEYS, roleLabel);
    if (!Object.hasOwn(role, 'id')) reject(`${roleLabel}.id is required.`);
    if (!Object.hasOwn(role, 'agent')) reject(`${roleLabel}.agent is required.`);
    const id = readRoleID(role.id, `${roleLabel}.id`);
    if (seen.has(id)) reject(`team role "${id}" is duplicated.`);
    seen.add(id);
    const normalized = {
      id,
      agent: readAgent(role.agent, `${roleLabel}.agent`),
    };
    if (Object.hasOwn(role, 'model')) normalized.model = readModel(role.model, `${roleLabel}.model`);
    return normalized;
  });
  const team = { label, roles };
  enforceDefinitionSize(team, 'team');
  return deepFreeze(team);
}

export function normalizeWorkflow(input) {
  const record = readPlainRecord(input, WORKFLOW_KEYS, 'workflow');
  if (!Object.hasOwn(record, 'label')) reject('workflow.label is required.');
  if (!Object.hasOwn(record, 'steps')) reject('workflow.steps is required.');
  if (!Object.hasOwn(record, 'acceptance')) reject('workflow.acceptance is required.');
  const label = readLabel(record.label, 'workflow.label');
  if (record.acceptance !== 'human') reject('workflow.acceptance must be "human".');
  const rawSteps = readPlainArray(record.steps, 'workflow.steps', { max: MAX_STEPS, min: 1 });
  const seen = new Set();
  const steps = rawSteps.map((entry, index) => {
    const stepLabel = `workflow.steps[${index}]`;
    const step = readPlainRecord(entry, STEP_KEYS, stepLabel);
    for (const key of ['id', 'role', 'kind', 'instructions', 'dependsOn', 'output']) {
      if (!Object.hasOwn(step, key)) reject(`${stepLabel}.${key} is required.`);
    }
    const id = readStepReference(step.id, `${stepLabel}.id`);
    if (seen.has(id)) reject(`workflow step "${id}" is duplicated.`);
    seen.add(id);
    const role = readRoleID(step.role, `${stepLabel}.role`);
    if (typeof step.kind !== 'string' || !STEP_KINDS.has(step.kind)) {
      reject(`${stepLabel}.kind must be "work" or "review".`);
    }
    const instructions = readInstruction(step.instructions, `${stepLabel}.instructions`);
    const rawDependencies = readPlainArray(step.dependsOn, `${stepLabel}.dependsOn`, { max: MAX_DEPENDENCIES });
    const dependencies = [];
    const dependencySet = new Set();
    for (const [dependencyIndex, dependency] of rawDependencies.entries()) {
      const dependencyID = readStepReference(dependency, `${stepLabel}.dependsOn[${dependencyIndex}]`);
      if (dependencySet.has(dependencyID)) reject(`${stepLabel}.dependsOn contains duplicate step "${dependencyID}".`);
      if (dependencyID === id) reject(`${stepLabel}.dependsOn must not reference itself.`);
      dependencySet.add(dependencyID);
      dependencies.push(dependencyID);
    }
    if (step.kind === 'review' && dependencies.length === 0) {
      reject(`${stepLabel} is a review and must depend on at least one step.`);
    }
    const output = readOutput(step.output, `${stepLabel}.output`);
    return {
      id,
      role,
      kind: step.kind,
      instructions,
      dependsOn: dependencies,
      output,
    };
  });
  topologicalOrder(steps);
  const workflow = { label, steps, acceptance: 'human' };
  enforceDefinitionSize(workflow, 'workflow');
  return deepFreeze(workflow);
}

export function compilePlan(teamInput, workflowInput) {
  const team = normalizeTeam(teamInput);
  const workflow = normalizeWorkflow(workflowInput);
  const roles = new Set(team.roles.map(role => role.id));
  for (const step of workflow.steps) {
    if (!roles.has(step.role)) {
      reject(`step "${step.id}" references unbound team role "${step.role}".`);
    }
  }
  const stepOrder = topologicalOrder(workflow.steps);
  return deepFreeze({ team, workflow, stepOrder });
}
