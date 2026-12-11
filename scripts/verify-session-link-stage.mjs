// Exercise a trusted staged/installed plugin CODE copy against an isolated
// mailbox and controlled host. Does not connect to OpenCode or load evidence.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const plugin = process.argv[2];
if (!plugin) throw new Error('Pass the explicit trusted plugin dist/index.js path');
const expectedTools = process.argv[3] === undefined ? 11 : Number(process.argv[3]);
assert(Number.isSafeInteger(expectedTools) && expectedTools >= 11);
const root = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'sl-delivery-host-'));
const previousData = process.env.SESSION_LINK_DATA_DIR;
const realSetInterval = globalThis.setInterval;
const realNow = Date.now;
const sender = 'ses_SYNTHETIC_sender', receiver = 'ses_SYNTHETIC_receiver';
const tools = new Map(), requests = [], nativeInbox = new Map();
let tick, dispose, db, loseReceipt = false;
let clock = realNow();
const checks = [];
function check(name, run) { run(); checks.push(name); }

try {
  process.env.SESSION_LINK_DATA_DIR = path.join(root, 'mail');
  Date.now = () => clock;
  globalThis.setInterval = callback => { tick = callback; return { unref() {} }; };
  const loaded = await import(pathToFileURL(path.resolve(plugin)).href);
  dispose = await loaded.setup({
    location: { directory: root },
    tool: { async transform(transform) { transform({ add(tool) { tools.set(tool.name, tool); } }); return { dispose() {} }; } },
    session: {
      hook() {},
      async get({ sessionID }) { return { id: sessionID, title: 'SYNTHETIC session', projectID: 'synthetic', location: { directory: root }, agent: 'general', time: { busy: clock, idle: clock - 1 } }; },
      async synthetic(request) {
        requests.push(request);
        if (!nativeInbox.has(request.id)) nativeInbox.set(request.id, request);
        if (loseReceipt) { loseReceipt = false; throw new Error('SYNTHETIC admission succeeded but response was lost'); }
        return { id: request.id, delivery: request.delivery, sessionID: request.sessionID };
      },
    },
  });
  db = new DatabaseSync(path.join(root, 'mail', 'mailbox.db'));
  const call = { sessionID: sender, agent: 'general', id: 'call_synthetic', messageID: 'msg_synthetic' };
  check(`all ${expectedTools} tools register, including the original 11`, () => {
    assert.equal(tools.size, expectedTools);
    for (const name of ['list','send','ask','converse','reply','final','broadcast','hire','workers','assign','fire']) assert(tools.has(`session_link_${name}`));
  });
  const sent = await tools.get('session_link_send').execute({ to: receiver, text: 'SYNTHETIC progress' }, call);
  check('actual send path requests in-flight steer', () => assert.equal(requests.at(-1).delivery, 'steer'));
  check('actual send path uses stable valid native id', () => assert.match(requests.at(-1).id, /^msg_session_link_[0-9a-f]{64}$/));
  check('actual envelope retains provenance and source time', () => { assert.match(requests.at(-1).text, /Provenance:/); assert.match(requests.at(-1).text, /Created: \d{4}-/); });
  check('actual receipt makes no false reading/running claim', () => { assert.match(sent.content, /confirms inbox admission, not reading/); assert.doesNotMatch(sent.content, /has been woken|awake and working/); });

  db.prepare("INSERT INTO workers(session_id,name,role,manager,hired_at,status) VALUES(?,?,?,?,?,'active')").run(receiver, 'SYNTHETIC-worker', 'fixture', sender, clock);
  const assigned = await tools.get('session_link_assign').execute({ worker: receiver, text: 'SYNTHETIC next task' }, call);
  check('actual assign path preserves next-task queue', () => assert.equal(requests.at(-1).delivery, 'queue'));
  check('assignment receipt distinguishes acceptance from execution', () => assert.match(assigned.content, /not confirmation that execution started|Admission is separate from worker acknowledgement, work and completion/));

  const before = nativeInbox.size;
  loseReceipt = true;
  await tools.get('session_link_send').execute({ to: receiver, text: 'SYNTHETIC retry-window' }, call);
  const first = requests.at(-1);
  const pending = db.prepare("SELECT * FROM mail WHERE status='pending'").all();
  check('lost admission receipt remains retriable', () => { assert.equal(pending.length, 1); assert.equal(pending[0].attempts, 1); });
  clock += 10001;
  await tick();
  const second = requests.at(-1);
  check('retry reuses same native id', () => assert.equal(second.id, first.id));
  check('retry creates only one native admission', () => assert.equal(nativeInbox.size, before + 1));
  check('retry eventually records successful admission', () => { const row = db.prepare('SELECT status,attempts FROM mail WHERE id=?').get(pending[0].id); assert.equal(row.status, 'delivered'); assert.equal(row.attempts, 2); });
  console.log(JSON.stringify({ pass: checks.length, fail: 0, checks, scope: 'actual staged plugin with controlled host; native runtime verified separately' }, null, 2));
} finally {
  try { db?.close(); } catch {}
  try { await dispose?.(); } catch {}
  globalThis.setInterval = realSetInterval;
  Date.now = realNow;
  if (previousData === undefined) delete process.env.SESSION_LINK_DATA_DIR;
  else process.env.SESSION_LINK_DATA_DIR = previousData;
  fs.rmSync(root, { recursive: true, force: true });
}
