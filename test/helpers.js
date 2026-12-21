// Shared test helpers. Synthetic local fixtures only.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Per-user temp root: %LOCALAPPDATA%\Temp\opencode on Windows, os.tmpdir() elsewhere.
export const TMP_ROOT = join(process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp') : tmpdir(), 'opencode');
mkdirSync(TMP_ROOT, { recursive: true });

/**
 * Remove a test folder. On Windows a file that is still open (a SQLite
 * mailbox, or a fresh file the virus scanner is reading) blocks the delete
 * with EPERM or EBUSY for a moment, so the delete is retried before failing.
 * Close the mailbox first: a retry cannot get past a handle the test holds.
 */
export function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** Unique temp workspace removed after the test; tracked closers run first. */
export function workspace(t, prefix = 'cw') {
  const dir = mkdtempSync(join(TMP_ROOT, `${prefix}-`));
  const closers = [];
  t.after(() => {
    const failures = [];
    for (const close of closers) {
      try { close(); } catch (error) { if (error.code !== 'CLOSED') failures.push(error); }
    }
    try { removeDir(dir); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Synthetic test workspace cleanup failed');
  });
  return { dir, track(close) { closers.push(close); } };
}
