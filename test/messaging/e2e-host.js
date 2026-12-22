// A simulated OpenCode 2 host for end-to-end tests of the hire -> assign ->
// work -> result loop. Synthetic sessions only; no provider is ever called.
//
// The host models the parts of OpenCode that the loop depends on:
// - sessions with busy/idle timestamps and archiving,
// - an inbox per session that reconciles a repeated message ID instead of
//   adding a second copy (as the native SessionInbox does),
// - turns: an admitted message with resume:true wakes an idle session, and a
//   "brain" function plays the model by calling OpenCrew tools,
// - faults: refused admission, a lost receipt after admission, a delivery that
//   never returns (process crash), a session that never runs (lost wake).
//
// The plugin is loaded as a fresh module for every start(), so a restart drops
// all in-memory state exactly like a new OpenCode process would.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TMP_ROOT, removeDir } from '../helpers.js';

let moduleCopy = 0;

// By default the plugin is loaded from source with OPENCREW_DATA_DIR set to a
// fresh temp folder. To exercise an installed package instead, pass
// `plugin: { moduleUrl, home, dataDir }`: the package's index.js is loaded with
// HOME/USERPROFILE pointing at `home` and no data dir override, so it picks
// its mailbox exactly as it would on a real machine (`dataDir` is where the
// test expects that mailbox to be).
// Report batching is off unless a test asks for it (`reportBatchMs`), so a
// test sees one wake per report; report-batching-e2e.test.js covers it.
export async function createHost(t, { label = 'e2e', pollIntervalMs = 25, stallAfterMs = 400, reportBatchMs = 0, panel = false, options = {}, plugin = null } = {}) {
  mkdirSync(TMP_ROOT, { recursive: true });
  const scratch = mkdtempSync(join(TMP_ROOT, `${label}-`));
  const dataDir = plugin?.dataDir ?? scratch;
  const projectDir = join(scratch, 'project');
  mkdirSync(projectDir, { recursive: true });
  const host = new SimHost({ dataDir, projectDir, options: { pollIntervalMs, stallAfterMs, reportBatchMs, ...options }, panel, plugin });
  t.after(async () => {
    await host.stopAll();
    host.closeDb();
    removeDir(scratch);
  });
  return host;
}

function withEnv(values, fn) {
  const prior = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

class SimHost {
  constructor({ dataDir, projectDir, options, panel = false, plugin = null }) {
    this.plugin = plugin;
    this.dataDir = dataDir;
    this.projectDir = projectDir;
    this.options = options;
    this.projectID = 'prj_e2e';
    this.sessions = new Map();
    this.instances = [];
    this.nextWorker = 0;
    this.callSeq = 0;
    this.syntheticCalls = [];   // every synthetic() call, including refused ones
    this.faults = [];           // [{ match(input) -> bool, mode, times }]
    this.hung = [];             // deliveries that never return (crash mid-call)
    this.toolErrors = [];
    this.brainFor = () => null; // brain chosen for sessions created by hire
    this.onCreate = null;       // optional hook to alter a created session (fault injection)
    this.db = null;
    // Opt-in panel host surface: plugin RPC, the host event stream and
    // session instruction entries.
    this.panel = panel;
    this.rpc = null;             // { definition, handlers } of the last registration
    this.rpcEvents = [];         // [{ name, data }] emitted by the plugin
    this.instructions = new Map(); // `${sessionID}\n${key}` -> value
    this.eventWaiters = [];
    this.eventQueue = [];
    this.sessionHooks = [];      // [{ name, callback }] from context.session.hook
    // Model catalogue: [{ providerID, id, variants? }], agent model lines by
    // agent ID, and the project default. Empty by default.
    this.models = [];
    this.agentModels = {};
    // Agent modes by agent ID, as OpenCode's agent list has them. Built-in
    // build and plan are primary; any other agent is a subagent unless set.
    this.agentModes = { build: 'primary', plan: 'primary' };
    this.agentSwitches = [];     // [{ sessionID, agent }] from session.switchAgent
    this.defaultModel = null;
    this.modelSwitches = [];     // [{ sessionID, model }] from session.switchModel
    this.turnEvents = false;     // also emit session.execution.succeeded after each turn
    // Emit a turn's events as OpenCode 2.5 does: session.inbox.delivered for
    // each message it takes in, then step started/ended around the model
    // step, then the execution's outcome.
    this.stepEvents = false;
  }

  // The tool definitions a model step of this session would be sent, after
  // every "context" hook ran (as OpenCode does before each request).
  // kind 'compaction' or 'generate' gives the tools of those side requests.
  async toolsFor(sessionID, instance = this.instances.at(-1), kind = 'context') {
    const input = { sessionID, agent: 'general', tools: {} };
    for (const [name, def] of instance.tools) input.tools[name] = { description: def.description, input: def.input };
    for (const hook of this.sessionHooks) if (hook.name === kind) await hook.callback(input);
    return input.tools;
  }

  // A message reaching a session (OpenCode's prompt hook, which runs before
  // the turn's first model call). Returns the session's agent afterwards.
  async prompt(sessionID, text = 'typed in the tab') {
    for (const hook of this.sessionHooks) if (hook.name === 'prompt') await hook.callback({ sessionID, messageID: `msg_${sessionID}`, prompt: { text }, delivery: 'steer' });
    return this.session(sessionID).info.agent;
  }

  // Push a host event (for example session.execution.started) to every
  // plugin instance subscribed through context.event.subscribe.
  emitHostEvent(event) {
    this.eventQueue.push(event);
    for (const wake of this.eventWaiters.splice(0)) wake();
  }

  // Every open event stream fails, as when the host restarts its event bus.
  breakEventStreams() {
    this.eventEpoch = (this.eventEpoch ?? 0) + 1;
    for (const wake of this.eventWaiters.splice(0)) wake();
  }

  async panelCall(method, input) {
    if (!this.rpc) throw new Error('the crew panel RPC is not registered');
    return this.rpc.handlers[method](input, { signal: new AbortController().signal });
  }

  // ---- sessions ----

  addSession(id, { title = id, brain = null } = {}) {
    const now = Date.now();
    this.sessions.set(id, {
      info: {
        id, title, projectID: this.projectID, agent: 'general', directory: this.projectDir,
        location: { directory: this.projectDir }, time: { created: now, idle: now },
      },
      inbox: [], seen: new Set(), queue: [], transcript: [], brain, turns: 0, running: false, disabled: false,
    });
    return id;
  }

  session(id) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`no simulated session ${id}`);
    return s;
  }

  inbox(id, kind) {
    return this.session(id).inbox.filter(m => kind === undefined || m.kind === kind);
  }

  archive(id) { this.session(id).info.time.archived = Date.now(); }
  remove(id) { this.sessions.delete(id); }

  // ---- faults ----

  // mode: 'refuse' (throw before admission), 'lose-receipt' (admit, then
  // throw), 'hang' (admit, never return). times: how many matching calls.
  fault(match, mode, times = 1) { this.faults.push({ match, mode, times }); }

  takeFault(input) {
    const fault = this.faults.find(f => f.times > 0 && f.match(input));
    if (!fault) return null;
    fault.times -= 1;
    return fault.mode;
  }

  // ---- OpenCode 2 context ----

  context(directory = this.projectDir) {
    const host = this;
    const location = { directory };
    const tools = new Map();
    const sessionApi = {
      async hook(name, callback) {
        const entry = { name, callback };
        host.sessionHooks.push(entry);
        return { async dispose() { host.sessionHooks = host.sessionHooks.filter(e => e !== entry); } };
      },
      async get({ sessionID }) {
        const s = host.sessions.get(sessionID);
        return s ? structuredClone(s.info) : undefined;
      },
      async switchAgent({ sessionID, agent }) {
        host.agentSwitches.push({ sessionID, agent });
        host.session(sessionID).info.agent = agent;
      },
      async switchModel({ sessionID, model }) {
        host.modelSwitches.push({ sessionID, model });
        host.session(sessionID).info.model = structuredClone(model);
      },
      async context({ sessionID }) { return structuredClone(host.session(sessionID).transcript); },
      async interrupt({ sessionID }) {
        const s = host.session(sessionID);
        s.info.time.idle = Math.max(Date.now(), (s.info.time.busy ?? 0) + 1);
        return { interrupted: true };
      },
      instructions: { entry: {
        async put({ sessionID, key, value }) { host.instructions.set(`${sessionID}\n${key}`, value); },
        async remove({ sessionID, key }) { host.instructions.delete(`${sessionID}\n${key}`); },
      } },
      async create(input) {
        const id = `ses_worker${++host.nextWorker}`;
        host.addSession(id, { title: input.title, brain: host.brainFor(input.title) });
        const s = host.session(id);
        Object.assign(s.info, { agent: input.agent ?? 'general' });
        if (input.model) s.info.model = input.model;
        if (input.permissions) s.info.permissions = input.permissions;
        host.onCreate?.(s.info);
        return structuredClone(s.info);
      },
      async update({ sessionID, archived }) {
        if (archived) host.archive(sessionID);
        return structuredClone(host.session(sessionID).info);
      },
      async synthetic(input) {
        host.syntheticCalls.push(input);
        const mode = host.takeFault(input);
        if (mode === 'refuse') throw new Error('simulated host refusal before admission');
        const s = host.sessions.get(input.sessionID);
        if (!s) throw new Error(`session ${input.sessionID} not found`);
        if (s.info.time.archived) throw new Error(`session ${input.sessionID} is archived`);
        host.admit(s, input);
        if (mode === 'lose-receipt') throw new Error('simulated receipt lost after admission');
        if (mode === 'hang') return new Promise(resolve => host.hung.push(resolve));
        return { id: input.id };
      },
    };
    const eventSurface = {
      event: {
        subscribe({ types, signal } = {}) {
          let index = host.eventQueue.length;
          const epoch = host.eventEpoch ?? 0;
          host.subscriptions = (host.subscriptions ?? 0) + 1;
          return {
            async *[Symbol.asyncIterator]() {
              while (!signal?.aborted) {
                if ((host.eventEpoch ?? 0) !== epoch) throw new Error('simulated event stream failure');
                if (index < host.eventQueue.length) {
                  const event = host.eventQueue[index++];
                  if (!types || types.includes(event.type)) yield event;
                  continue;
                }
                await new Promise(resolve => {
                  host.eventWaiters.push(resolve);
                  signal?.addEventListener('abort', resolve, { once: true });
                });
              }
            },
          };
        },
      },
    };
    const panelSurface = !host.panel ? {} : {
      rpc: {
        async register(definition, handlers) {
          host.rpc = { definition, handlers };
          return {
            dispose() { if (host.rpc?.handlers === handlers) host.rpc = null; },
            events: { emit(name, data) { host.rpcEvents.push({ name, data }); } },
          };
        },
      },
    };
    return {
      tools,
      context: {
        ...eventSurface,
        ...panelSurface,
        location,
        options: { ...host.options },
        model: {
          async list() { return { location, data: structuredClone(host.models) }; },
          async default() { return { location, data: structuredClone(host.defaultModel) }; },
        },
        agent: { async get({ agentID }) {
          // host.missingAgents simulates a plugin (oh-my-opencode-slim) that removed an agent.
          if (host.missingAgents?.has(agentID)) throw new Error(`Agent not found: ${agentID}`);
          const model = host.agentModels[agentID];
          return { location, data: { id: agentID, mode: host.agentModes[agentID] ?? 'subagent', permissions: [{ action: '*', resource: '*', effect: 'allow' }], ...(model ? { model: structuredClone(model) } : {}) } };
        } },
        session: sessionApi,
        tool: { transform(edit) { edit({ add: def => tools.set(def.name, def) }); } },
      },
    };
  }

  // Native inbox admission: a repeated message ID is reconciled, not re-added.
  admit(s, input) {
    if (input.id === undefined) input = { ...input, id: `msg_native${++this.callSeq}` };
    if (s.seen.has(input.id)) return;
    s.seen.add(input.id);
    const message = { id: input.id, text: input.text, kind: input.metadata?.kind, mailId: input.metadata?.mailId, at: Date.now() };
    s.inbox.push(message);
    s.queue.push(message);
    if (input.resume !== false) this.wake(s);
  }

  wake(s) {
    if (s.running || !s.brain || s.disabled) return;
    s.running = true;
    setImmediate(() => this.runTurns(s));
  }

  async runTurns(s) {
    try {
      while (s.queue.length && !s.disabled && this.sessions.get(s.info.id) === s) {
        const batch = s.queue.splice(0);
        s.info.time.busy = Date.now();
        s.turns += 1;
        const turn = s.turns;
        let modelError = null;
        const id = s.info.id;
        if (this.stepEvents) {
          for (const message of batch) this.emitHostEvent({ type: 'session.inbox.delivered', data: { sessionID: id, inboxID: message.id } });
          this.emitHostEvent({ type: 'session.step.started', data: { sessionID: id } });
        }
        try {
          await s.brain(this.brainContext(s, turn), batch);
        } catch (error) {
          // A brain that throws { modelError } plays a failed model call:
          // OpenCode ends the turn with outcome "failed" and emits the error.
          if (error?.modelError) modelError = error.modelError;
          else this.toolErrors.push({ session: s.info.id, error });
        }
        // Idle strictly after busy so sessionState() reads idle.
        s.info.time.idle = Math.max(Date.now(), s.info.time.busy + 1);
        s.info.outcome = modelError ? 'failed' : 'succeeded';
        if (this.stepEvents) this.emitHostEvent({ type: modelError ? 'session.step.failed' : 'session.step.ended', data: { sessionID: id } });
        if (modelError) this.emitHostEvent({ type: 'session.execution.failed', data: { sessionID: s.info.id, error: modelError } });
        else if (this.turnEvents || this.stepEvents) this.emitHostEvent({ type: 'session.execution.succeeded', data: { sessionID: s.info.id } });
      }
    } finally {
      s.running = false;
    }
  }

  brainContext(s, turn) {
    const host = this;
    return {
      sessionID: s.info.id,
      turn,
      say(text) { s.transcript.push({ type: 'assistant', content: [{ type: 'text', text }] }); },
      async call(name, input, { instance = 0, callID, messageID } = {}) {
        // A model can only call a tool its request offered.
        const live = host.instances[instance];
        if (live && !(name in await host.toolsFor(s.info.id, live))) {
          throw new Error(`${s.info.id} called ${name}, which its model request did not offer`);
        }
        const id = callID ?? `call_${++host.callSeq}`;
        return host.call(name, input, { sessionID: s.info.id, id, messageID: messageID ?? `msg_${s.info.id}_${turn}`, instance });
      },
    };
  }

  // ---- plugin instances ----

  async start({ directory = this.projectDir } = {}) {
    const { tools, context } = this.context(directory);
    let dispose;
    if (this.plugin) {
      const { home, moduleUrl } = this.plugin;
      // The module reads its home at import time and checks its own package
      // files during setup, so both run with the redirected home.
      dispose = await withEnv({ HOME: home, USERPROFILE: home, OPENCREW_DATA_DIR: undefined, SESSION_LINK_DATA_DIR: undefined }, async () => {
        const plugin = await import(`${moduleUrl}?e2e_${++moduleCopy}`);
        return plugin.default.setup(context);
      });
    } else {
      let setup;
      await withEnv({ OPENCREW_DATA_DIR: this.dataDir }, async () => {
        ({ setup } = await import(`../../src/messaging/server.js?e2e_${++moduleCopy}`));
      });
      dispose = await setup(context);
    }
    if (!tools.size) throw new Error('OpenCrew registered no tools');
    const instance = { tools, dispose, stopped: false };
    this.instances.push(instance);
    return instance;
  }

  // A crash: the instance stops without any chance to finish in-flight work.
  async stop(instance = this.instances[0]) {
    if (!instance || instance.stopped) return;
    instance.stopped = true;
    this.instances = this.instances.filter(i => i !== instance);
    await instance.dispose();
  }

  async stopAll() {
    for (const instance of [...this.instances]) await this.stop(instance);
  }

  async restart() {
    await this.stopAll();
    return this.start();
  }

  async call(name, input, { sessionID, id, messageID, instance = 0, agent = 'general' }) {
    const live = this.instances[instance];
    if (!live) throw new Error('OpenCrew is not running');
    const tool = live.tools.get(name);
    if (!tool) throw new Error(`unknown tool ${name}`);
    const result = await tool.execute(input, { agent, sessionID, id: id ?? `call_${++this.callSeq}`, messageID: messageID ?? `msg_${this.callSeq}` });
    return result.content;
  }

  // ---- mailbox inspection (a separate read connection, like a panel) ----

  get mailbox() {
    if (!this.db) {
      this.db = new DatabaseSync(join(this.dataDir, 'mailbox.db'));
      this.db.exec('PRAGMA busy_timeout = 5000');
    }
    return this.db;
  }

  closeDb() { try { this.db?.close(); } catch {} this.db = null; }

  rows(sql, ...args) { return this.mailbox.prepare(sql).all(...args); }
  row(sql, ...args) { return this.mailbox.prepare(sql).get(...args); }

  // Simulate the passage of the delivery lease after a crash.
  expireLeases() { this.mailbox.prepare(`UPDATE mail SET lease_until=0 WHERE status='delivering'`).run(); }
  // Simulate the retry backoff elapsing.
  skipBackoff() { this.mailbox.prepare(`UPDATE mail SET next_retry_at=0 WHERE status='pending'`).run(); }

  async until(predicate, { timeout = 5000, what = 'condition' } = {}) {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      if (await predicate()) return;
      await delay(10);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  // Wait until nothing is pending or delivering and no session is mid-turn.
  async settle({ timeout = 5000 } = {}) {
    await this.until(() => {
      const open = this.row(`SELECT COUNT(*) n FROM mail WHERE status IN ('pending','delivering')`).n;
      const busy = [...this.sessions.values()].some(s => s.running);
      return open === 0 && !busy;
    }, { timeout, what: 'the mailbox to settle' });
  }
}

// ---- reusable brains ----

export const ATTEMPT = /Attempt: (att_[A-Za-z0-9_-]+)/;
export const ASSIGNMENT = /TRACKED (?:ASSIGNMENT|REPORT for assignment) (asg_[A-Za-z0-9_-]+)/;

// Plays a worker that acknowledges, does the work and submits a result.
export function diligentWorker({ result = task => `DONE: ${task}`, log = [] } = {}) {
  return async (ctx, messages) => {
    for (const message of messages) {
      if (message.kind !== 'task' && message.kind !== 'assignment_nudge') continue;
      const attempt = ATTEMPT.exec(message.text)?.[1];
      if (!attempt) continue;
      const task = /\nManager: \S+\n\n([\s\S]*?)\n\nBefore starting work/.exec(message.text)?.[1]?.trim() ?? '';
      log.push({ session: ctx.sessionID, attempt });
      await ctx.call('opencrew_report', { attempt_id: attempt, state: 'picked_up' });
      await ctx.call('opencrew_report', { attempt_id: attempt, state: 'submitted', text: result(task, attempt) });
    }
  };
}

// Records every report it is woken with, keyed by attempt.
export function recordingManager(received = []) {
  return async (_ctx, messages) => {
    for (const message of messages) received.push(message);
  };
}

// One delivery can carry several reports (report batching). Returns the
// text of each report in it, in order.
export function reportsIn(text) {
  return String(text).split(/\n\n(?=\[opencrew\] Message )/).filter(part => /TRACKED REPORT for assignment/.test(part));
}
