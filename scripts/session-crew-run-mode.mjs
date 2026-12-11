#!/usr/bin/env node
// Operator-only run mode control for an explicitly targeted local stage mailbox.
// This is not an agent tool, GUI/RPC surface, auto-resume or deployment path.
import { lstatSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runStageMailboxAllowed } from '../src/messaging/stage-mailbox.js';
import { makeRunMode, RunModeError } from '../src/messaging/run-mode.js';

const USAGE = 'usage: node scripts/session-crew-run-mode.mjs status|pause|resume --stage-mailbox <absolute existing stage dir>';
const ACTIONS = ['status', 'pause', 'resume'];

function usage(message) {
  throw new Error(message ? `${message}\n${USAGE}` : USAGE);
}

function parseArgs(argv) {
  if (argv.length !== 3) usage('exactly three arguments are required.');
  const [action, flag, input] = argv;
  if (!ACTIONS.includes(action)) usage(`unknown action "${action}".`);
  if (flag !== '--stage-mailbox') usage('the only accepted option is --stage-mailbox.');
  if (typeof input !== 'string' || !isAbsolute(input)) usage('the stage mailbox must be an absolute path.');
  return { action, stageDir: resolve(input) };
}

function validateStage(stageDir) {
  if (!runStageMailboxAllowed(stageDir)) {
    throw new Error('the stage mailbox is outside the approved synthetic temp location or has an unsafe path component.');
  }
  const stage = lstatSync(stageDir, { throwIfNoEntry: false });
  if (!stage?.isDirectory() || stage.isSymbolicLink()) {
    throw new Error('the stage mailbox must be an existing regular directory, not a link.');
  }
  const mailboxPath = join(stageDir, 'mailbox.db');
  const mailbox = lstatSync(mailboxPath, { throwIfNoEntry: false });
  if (!mailbox?.isFile() || mailbox.isSymbolicLink() || mailbox.nlink !== 1) {
    throw new Error('the stage mailbox must contain an existing regular mailbox.db, not a link.');
  }
  return mailboxPath;
}

function hasTable(db, name) {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name));
}

function run() {
  const { action, stageDir } = parseArgs(process.argv.slice(2));
  const mailboxPath = validateStage(stageDir);

  let db;
  try {
    db = new DatabaseSync(mailboxPath, { readOnly: action === 'status' });
    db.exec('PRAGMA busy_timeout = 5000');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version !== 2) {
      throw new Error('the stage mailbox is not schema version 2; no run mode change was attempted.');
    }
    if (!hasTable(db, 'mail') || !hasTable(db, 'crew_runs')) {
      throw new Error('the stage mailbox is not an initialized Session Crew schema-2 mailbox.');
    }
    const policy = makeRunMode(db);
    const result = action === 'status'
      ? policy.read()
      : policy.set(action === 'pause' ? 'paused' : 'active');
    process.stdout.write(JSON.stringify({
      mode: result.mode,
      epoch: result.epoch,
      updatedAt: result.updatedAt,
    }) + '\n');
  } finally {
    try { db?.close(); } catch { /* keep the original failure */ }
  }
}

function safeMessage(error) {
  if (error instanceof RunModeError || error instanceof Error) {
    if (String(error?.code ?? '').startsWith('SQLITE_')) {
      return /busy|locked/i.test(String(error.message)) ? 'the stage mailbox is busy; retry the operator command.' : 'the stage mailbox operation failed; no state was guessed.';
    }
    return error.message;
  }
  return 'the stage mailbox operation failed; no state was guessed.';
}

try {
  run();
} catch (error) {
  process.stderr.write(`session-crew-run-mode: ${safeMessage(error)}\n`);
  process.exitCode = 1;
}
