import assert from 'node:assert/strict';
import test from 'node:test';
import { LOOP_BLOCK_AT, LOOP_WARN_AT, createLoopGuard, registerLoopGuard } from '../../src/messaging/loop-guard.js';

let seq = 0;
const call = (tool, input, content, extra = {}) => ({
  sessionID: 'ses_worker1', tool, input, id: `call_${++seq}`, status: 'completed', result: { content }, ...extra,
});

test('the same call with the same result gets a notice from the 3rd time and read-only tools are refused after the 5th', () => {
  const guard = createLoopGuard();
  const events = [];
  for (let i = 1; i <= LOOP_BLOCK_AT; i++) {
    guard.before(call('read', { filePath: '/p/a.js' }, ''));
    const event = call('read', { filePath: '/p/a.js' }, 'same text');
    assert.equal(guard.after(event), i);
    events.push(event);
  }
  for (const [i, event] of events.entries()) {
    if (i + 1 < LOOP_WARN_AT) assert.equal(event.result.content, 'same text');
    else assert.match(event.result.content, /same text\n\n\[opencrew\] This exact read call has returned the same result \d times in a row/);
  }
  assert.match(events[2].result.content, /2 more time\(s\) will be refused/);
  assert.throws(() => guard.before(call('read', { filePath: '/p/a.js' }, '')), /Refused: this exact read call returned the same result 5 times/);
  // A different call is allowed and starts a new count.
  guard.before(call('read', { filePath: '/p/b.js' }, ''));
  assert.equal(guard.after(call('read', { filePath: '/p/b.js' }, 'other')), 1);
  guard.before(call('read', { filePath: '/p/a.js' }, ''));
});

test('a changed result, a different argument order or another session count correctly', () => {
  const guard = createLoopGuard();
  assert.equal(guard.after(call('grep', { pattern: 'x', path: '/p' }, 'r1')), 1);
  assert.equal(guard.after(call('grep', { path: '/p', pattern: 'x' }, 'r1')), 2, 'key order does not matter');
  assert.equal(guard.after(call('grep', { path: '/p', pattern: 'x' }, 'r2')), 1, 'new information resets the count');
  assert.equal(guard.after(call('grep', { path: '/p', pattern: 'x' }, 'r2', { sessionID: 'ses_other' })), 1, 'sessions are separate');
  assert.equal(guard.after(call('grep', { path: '/p', pattern: 'x' }, 'r2')), 2);
});

test('other tools only get the notice, failed calls do not count, and a call seen twice counts once', () => {
  const guard = createLoopGuard();
  for (let i = 0; i < LOOP_BLOCK_AT + 2; i++) guard.after(call('shell', { command: 'ls' }, [{ type: 'text', text: 'a b' }]));
  guard.before(call('shell', { command: 'ls' }, ''));
  const last = call('shell', { command: 'ls' }, [{ type: 'text', text: 'a b' }]);
  guard.after(last);
  assert.equal(last.result.content.at(-1).type, 'text');
  assert.match(last.result.content.at(-1).text, /returned the same result 8 times/);

  const failed = call('read', { filePath: '/x' }, 'err', { status: 'error' });
  assert.equal(guard.after(failed), 0);
  const once = call('read', { filePath: '/y' }, 'y');
  assert.equal(guard.after(once), 1);
  assert.equal(guard.after(once), 0, 'the same call ID from a second OpenCrew instance is ignored');
  assert.equal(guard.after(call('read', { filePath: '/y' }, 'y')), 2);
});

test('registerLoopGuard hooks into tool execution when the host has tool hooks, and does nothing otherwise', async () => {
  const hooks = new Map();
  let disposed = 0;
  const context = { tool: { async hook(name, cb) { hooks.set(name, cb); return { dispose() { disposed++; } }; } } };
  const guard = createLoopGuard();
  const dispose = await registerLoopGuard({ context, guard });
  assert.deepEqual([...hooks.keys()], ['execute.before', 'execute.after']);
  for (let i = 0; i < LOOP_BLOCK_AT; i++) await hooks.get('execute.after')(call('glob', { pattern: '*.js' }, 'a.js'));
  await assert.rejects(hooks.get('execute.before')(call('glob', { pattern: '*.js' }, '')), /Refused/);
  await dispose();
  assert.equal(disposed, 2);

  const off = new Map();
  await registerLoopGuard({ context: { tool: { async hook(name, cb) { off.set(name, cb); } } }, enabled: false, guard });
  assert.equal(off.size, 0, 'loopGuard: false registers nothing');
  await (await registerLoopGuard({ context: { tool: {} }, guard }))();
});
