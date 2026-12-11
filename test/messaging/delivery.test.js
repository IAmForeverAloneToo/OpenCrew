import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryModeForMail, messageIdForMail, makeSyntheticDelivery, acceptedDeliveryText } from '../../src/messaging/delivery.js';

const row = {
  id: 'sl_SYNTHETIC_1', kind: 'send', to_session: 'ses_SYNTHETIC_receiver',
  from_session: 'ses_SYNTHETIC_sender', reply_to: null, created_at: 1795059060420,
};

test('peer messages, questions and conversations are in-flight steers, not next-turn queues', () => {
  for (const kind of ['send', 'ask', 'converse']) assert.equal(deliveryModeForMail({ ...row, kind }), 'steer');
});

test('intentional task ordering and unknown kinds remain queued', () => {
  for (const kind of ['task', 'future-kind', null]) assert.equal(deliveryModeForMail({ ...row, kind }), 'queue');
});

test('retry ids are stable, distinct and valid native message-id strings', () => {
  const id = messageIdForMail(row.id);
  assert.match(id, /^msg_session_link_[0-9a-f]{64}$/);
  assert.equal(messageIdForMail(row.id), id);
  assert.notEqual(messageIdForMail(row.id + '_other'), id);
  assert.throws(() => messageIdForMail(''), TypeError);
});

test('the synthetic request preserves the full envelope and provenance without claiming it was read', () => {
  const text = 'SYNTHETIC\n' + 'x'.repeat(100_000) + '\nEND';
  const request = makeSyntheticDelivery(row, text);
  assert.equal(request.text, text);
  assert.equal(request.sessionID, row.to_session);
  assert.equal(request.id, messageIdForMail(row.id));
  assert.equal(request.metadata.mailId, row.id);
  assert.equal(request.metadata.createdAt, row.created_at);
  assert.equal(request.metadata.fromSession, row.from_session);
  assert.equal(request.delivery, 'steer');
  assert.equal(request.resume, true);
});

test('receipt distinguishes admission from reading or running, including intentional queues', () => {
  const live = acceptedDeliveryText(row, 'Synthetic receiver');
  assert.match(live, /delivery=steer/);
  assert.match(live, /not reading, execution or completion/);
  assert.doesNotMatch(live, /has been woken|awake and working/);
  const task = acceptedDeliveryText({ ...row, kind: 'task' }, 'Synthetic worker');
  assert.match(task, /delivery=queue/);
  assert.match(task, /stays queued/);
});
