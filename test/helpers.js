// Shared test helpers. Synthetic local fixtures only.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Per-user temp root: %LOCALAPPDATA%\Temp\opencode on Windows, os.tmpdir() elsewhere.
export const TMP_ROOT = join(process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp') : tmpdir(), 'opencode');
mkdirSync(TMP_ROOT, { recursive: true });

/** Unique temp workspace removed after the test; tracked closers run first. */
export function workspace(t, prefix = 'cw') {
  const dir = mkdtempSync(join(TMP_ROOT, `${prefix}-`));
  const closers = [];
  t.after(() => {
    const failures = [];
    for (const close of closers) {
      try { close(); } catch (error) { if (error.code !== 'CLOSED') failures.push(error); }
    }
    try { rmSync(dir, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Synthetic test workspace cleanup failed');
  });
  return { dir, track(close) { closers.push(close); } };
}
