import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Every delivered envelope becomes part of the recipient's context and is
// re-read on each later model call, so these tests pin what it must not carry.
const PEER_NOTE = /Provenance: this was written by another AI session/g;

async function harness(t, label) {
  const base = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, `${label}-`));
  const previous = process.env.SESSION_LINK_DATA_DIR;
  process.env.SESSION_LINK_DATA_DIR = directory;
  let setup;
  try { ({ setup } = await import(`../../src/messaging/server.js?${label}`)); }
  finally {
    if (previous === undefined) delete process.env.SESSION_LINK_DATA_DIR;
    else process.env.SESSION_LINK_DATA_DIR = previous;
  }
  const tools = new Map(), delivered = [];
  const location = { directory };
  const info = (id, title) => ({ id, projectID: 'test', location, directory, agent: 'general', title, time: {} });
  const sessions = new Map([['ses_manager', info('ses_manager', 'Manager')], ['ses_peer', info('ses_peer', 'Peer')]]);
  let next = 0, onDeliver = () => {};
  const dispose = await setup({
    location,
    model: { async list() { return { location, data: [] }; } },
    agent: { async get({ agentID }) { return { location, data: { id: agentID, permissions: [{ action: '*', resource: '*', effect: 'allow' }] } }; } },
    session: {
      hook() {},
      async get({ sessionID }) { return sessions.get(sessionID); },
      async create(input) {
        const id = `ses_worker${++next}`;
        sessions.set(id, { ...info(id, input.title), ...input, id });
        return sessions.get(id);
      },
      async synthetic(input) { delivered.push(input); onDeliver(input); return { id: input.id }; },
    },
    tool: { transform(edit) { edit({ add: def => tools.set(def.name, def) }); } },
  });
  t.after(async () => { await dispose(); rmSync(directory, { recursive: true, force: true }); });
  let seq = 0;
  const run = (name, input, sessionID = 'ses_manager') => tools.get(name).execute(input, {
    agent: 'general', sessionID, id: `call_${++seq}`, messageID: `msg_${seq}`,
  });
  return { run, delivered, setOnDeliver: fn => { onDeliver = fn; } };
}

test('a conversation turn carries only the turns since the recipient last spoke', async t => {
  const h = await harness(t, 'envelope-converse');
  let turn = 0;
  h.setOnDeliver(input => {
    if (input.metadata.kind !== 'converse') return;
    const id = /Conversation (\S+)/.exec(input.text)[1];
    turn += 1;
    setTimeout(() => h.run(turn === 1 ? 'session_link_reply' : 'session_link_final',
      { text: turn === 1 ? 'PEER_CLARIFYING_QUESTION' : 'PEER_FINAL_ANSWER', conversation_id: id }, 'ses_peer'), 20);
  });
  const first = await h.run('session_link_converse', { to: 'ses_peer', text: 'FIRST_REQUEST_BODY', timeout_sec: 10 });
  assert.match(first.content, /PEER_CLARIFYING_QUESTION/);
  const id = /conversation (conv_\S+?)\]/.exec(first.content)?.[1] ?? /"conversation_id": "([^"]+)"/.exec(first.content)[1];
  const second = await h.run('session_link_converse', { to: 'ses_peer', conversation_id: id, text: 'SECOND_REQUEST_BODY', timeout_sec: 10 });
  assert.match(second.content, /PEER_FINAL_ANSWER/);

  const turns = h.delivered.filter(input => input.metadata.kind === 'converse').map(input => input.text);
  assert.equal(turns.length, 2);
  assert.match(turns[0], /SENDER: FIRST_REQUEST_BODY/);
  assert.match(turns[1], /SENDER: SECOND_REQUEST_BODY/);
  assert(!turns[1].includes('FIRST_REQUEST_BODY'), 'the first turn is already in the recipient history');
  assert(!turns[1].includes('PEER_CLARIFYING_QUESTION'), 'the recipient wrote this turn itself');
  assert.match(turns[1], /2 earlier turn\(s\)/);
  for (const text of turns) {
    assert.equal(text.match(PEER_NOTE).length, 1, 'the provenance note appears once');
    assert(!text.includes('session_link_send'), 'a conversation is answered with reply or final, not send');
  }
});

test('plain mail invites a reply only when one is needed; tracked envelopes name their own tool', async t => {
  const h = await harness(t, 'envelope-kinds');
  await h.run('session_link_send', { to: 'ses_peer', text: 'PLAIN_UPDATE' });
  const plain = h.delivered.at(-1).text;
  assert.match(plain, /If a reply is needed, call session_link_send/);
  assert.match(plain, /Do not reply only to acknowledge or thank/);

  const hired = await h.run('session_link_hire', { name: 'parser', mission: 'Write the parser.' });
  assert.match(hired.content, /Hired standalone worker/);
  const mission = h.delivered.at(-1).text;
  assert.match(mission, /send no acknowledgements or progress updates/);
  assert(!/If a reply is needed|To reply, call/.test(mission));

  const assigned = await h.run('session_link_assign', { worker: 'parser', text: 'Add tests.' });
  const attempt = /attempt (att_\S+)/.exec(assigned.content)[1];
  const task = h.delivered.at(-1).text;
  assert.match(task, /Put your results in the submitted report text/);
  assert(!/If a reply is needed|To reply, call/.test(task));

  await h.run('session_link_report', { attempt_id: attempt, state: 'picked_up' }, 'ses_worker1');
  await h.run('session_link_report', { attempt_id: attempt, state: 'submitted', text: 'REPORT_BODY' }, 'ses_worker1');
  const report = h.delivered.at(-1);
  assert.equal(report.sessionID, 'ses_manager');
  assert.match(report.text, /REPORT_BODY/);
  assert(!/If a reply is needed|To reply, call/.test(report.text));
  for (const text of [plain, mission, task, report.text]) assert.equal(text.match(PEER_NOTE).length, 1);

  await h.run('session_link_dispatch', { to: ['ses_peer'], text: 'DISPATCH_BODY' });
  const request = h.delivered.at(-1).text;
  assert.equal(request.match(PEER_NOTE).length, 1, 'the request envelope is not wrapped in a second note');
  assert(!request.includes('session_link_send'), 'requests are answered with session_link_answer');
});
