// Live OpenCrew transport policy. This module transports coordination,
// not evidence.
import { createHash } from 'node:crypto';
import { NATIVE_MESSAGE_ID_PREFIX } from './legacy-names.js';

export const DELIVERY_POLICY_VERSION = 'inflight-v1';
const LIVE_KINDS = new Set(['send', 'ask', 'converse', 'assignment_report']);

export function deliveryModeForMail(row) {
  // Tasks, initial missions and unknown future kinds retain next-turn ordering.
  return LIVE_KINDS.has(row.kind) ? 'steer' : 'queue';
}

export function messageIdForMail(mailId) {
  if (typeof mailId !== 'string' || mailId.length === 0) throw new TypeError('mail id is required');
  // SessionInbox reconciles an already-admitted/promoted matching id. Reusing
  // this id closes the enqueue-success/receipt-failure retry window without
  // mutating or deleting any existing message.
  return NATIVE_MESSAGE_ID_PREFIX + createHash('sha256').update(mailId).digest('hex');
}

export function makeSyntheticDelivery(row, text) {
  if (typeof row.to_session !== 'string' || !row.to_session) throw new TypeError('target session is required');
  if (typeof text !== 'string') throw new TypeError('enveloped text must be a string');
  const delivery = deliveryModeForMail(row);
  return {
    sessionID: row.to_session,
    id: messageIdForMail(row.id),
    text,
    description: `opencrew ${row.kind} ${row.id}`,
    metadata: {
      plugin: 'opencrew', mailId: row.id, kind: row.kind,
      replyTo: row.reply_to ?? null, fromSession: row.from_session,
      createdAt: row.created_at, delivery,
    },
    delivery,
    resume: true,
  };
}

export function acceptedDeliveryText(row, title) {
  const mode = deliveryModeForMail(row);
  const timing = mode === 'steer'
    ? 'It is eligible at the next step boundary during ongoing work.'
    : 'It stays queued until the recipient is ready for its next task.';
  return `Accepted mail ${row.id} into session ${row.to_session} (${title || 'untitled'}; delivery=${mode}). ${timing} Resume requested if idle. This confirms inbox admission, not reading, execution or completion.`;
}
