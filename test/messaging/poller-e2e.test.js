// The delivery poller and plugin shutdown: fair delivery across recipients,
// a leaked instance's mailbox handle, and tool calls that wait at shutdown.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHost, recordingManager } from './e2e-host.js';

const MANAGER = 'ses_manager';

async function setup(t, options = {}) {
  const host = await createHost(t, options);
  host.addSession(MANAGER, { title: 'Manager', brain: recordingManager([]) });
  await host.start();
  return host;
}

function queueMail(host, to, count, createdAt) {
  const insert = host.mailbox.prepare(`INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title, text, kind, status)
    VALUES (?, ?, ?, 'test', 'Manager', '', ?, '', ?, 'send', 'pending')`);
  for (let i = 0; i < count; i++) insert.run(`sl_test_${to}_${i}`, createdAt + i, MANAGER, to, `note ${i} for ${to}`);
}

test('a long queue for one busy session does not hold up mail to other sessions', async t => {
  const host = await setup(t, { label: 'e2e-poller-fair' });
  host.addSession('ses_busy', { title: 'Busy' });
  host.addSession('ses_other', { title: 'Other' });
  // Every delivery to the busy session is admitted and never returns.
  host.fault(input => input.sessionID === 'ses_busy', 'hang', 1000);
  const start = Date.now() - 60_000;
  queueMail(host, 'ses_busy', 60, start);
  queueMail(host, 'ses_other', 1, start + 1000);
  await host.until(() => host.inbox('ses_other').length === 1, { what: 'mail to the other session', timeout: 3000 });
  assert.equal(host.inbox('ses_busy').length, 1, 'the busy session gets one message at a time');
});

test('a call that waits for an answer ends with a plain reason when the plugin stops', async t => {
  const host = await setup(t, { label: 'e2e-poller-shutdown' });
  host.addSession('ses_peer', { title: 'Peer' });
  const waiting = host.call('opencrew_ask', { to: 'ses_peer', text: 'Which port?', timeout_ms: 60_000 }, { sessionID: MANAGER });
  await host.until(() => host.inbox('ses_peer').length === 1, { what: 'the question' });
  const stoppedAt = Date.now();
  await host.stopAll();
  const reply = await waiting;
  assert(Date.now() - stoppedAt < 2000, 'the wait ended at shutdown');
  assert.match(reply, /OpenCrew stopped while this call was waiting/);
  assert.doesNotMatch(reply, /database|not open/i);
});

test('an instance that was never disposed gives up its mailbox connection when a new one starts', async t => {
  const host = await setup(t, { label: 'e2e-poller-leak' });
  // The host starts the same folder again without disposing the first one.
  await host.start();
  // The first instance's connection is closed: on Windows an open handle
  // would keep the mailbox from being moved or deleted.
  assert.match(await host.call('opencrew_workers', {}, { sessionID: MANAGER, instance: 0 }), /opencrew error in opencrew_workers: .*not open/i);
  assert.doesNotMatch(await host.call('opencrew_workers', {}, { sessionID: MANAGER, instance: 1 }), /opencrew error/);
});
