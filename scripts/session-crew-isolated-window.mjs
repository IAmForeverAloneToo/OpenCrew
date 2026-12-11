// Native window qualification helper. Called only by the explicitly approved
// --desktop-window mode using a fresh test home, port and synthetic sessions.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export async function prepareRunWindowFixture({ request, stage, fixture, location, root }) {
  assert(path.relative(root, location) === 'synthetic-project');
  assert(path.dirname(fixture) === path.join(root, 'AppData', 'Local', 'Temp', 'opencode'));
  const label = 'Synthetic Crew UI ' + randomUUID().slice(0, 8);
  const sessions = [];
  for (const title of [label, ...[1, 2, 3].map(n => `${label} worker ${n}`)]) {
    const record = await request('POST', '/api/session', { title, location: { directory: location } });
    assert.match(record.id, /^ses_[\w-]+$/);
    assert.equal(record.title, title);
    assert.equal(path.resolve(record.location.directory).toLowerCase(), path.resolve(location).toLowerCase());
    assert(record.projectID);
    sessions.push(record);
  }
  const [manager, ...workers] = sessions;
  assert(workers.every(worker => worker.projectID === manager.projectID));
  const fromStage = name => import(pathToFileURL(path.join(stage, 'dist', name)).href);
  const [{ makeRunMode }, { createAssignmentTools }, { makeCrewRuns }] = await Promise.all([
    fromStage('run-mode.js'), fromStage('assignments.js'), fromStage('crew-runs.js'),
  ]);
  const db = new DatabaseSync(path.join(fixture, 'mailbox.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const add = db.prepare(`INSERT INTO workers(session_id,name,title,manager,hired_at,status) VALUES(?,?,?,?,?,'active')`);
    workers.forEach((worker, index) => add.run(worker.id, `ui-worker-${index + 1}`, worker.title, manager.id, Date.now()));
    const runMode = makeRunMode(db);
    const assignments = createAssignmentTools({
      db, getSessionInfo: async id => sessions.find(session => session.id === id) ?? null,
      insertMail() { assert.fail('Visual fixture must not create mail.'); },
      async admitMail() { assert.fail('Visual fixture must not request worker turns.'); },
      runMode,
    });
    const run = makeCrewRuns({ db, assignmentAdapter: assignments.runAdapter, runMode });
    const marker = `PRIVATE_UI_BRIEF_${randomUUID()}`;
    const outputs = workers.map((worker, index) => ({ worker: worker.id, output: `visual-output-${index + 1}.txt` }));
    await run.tools.find(t => t.name === 'session_link_run_start').execute({
      brief: marker, idempotency_key: 'synthetic-desktop-panel', workers: outputs,
    }, { sessionID: manager.id });
    const records = run.readRuns({ manager: manager.id }).runs;
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'prepared');
    assert.equal(db.prepare('SELECT count(*) n FROM mail').get().n, 0);
    return { label, managerID: manager.id, workers: workers.map(w => w.id), runID: records[0].runID, marker, outputs };
  } finally { db.close(); }
}

async function until(check, description, milliseconds = 18_000) {
  const deadline = Date.now() + milliseconds;
  do {
    const value = await check();
    if (value) return value;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`Isolated Desktop: timed out waiting for ${description}.`);
}

function debugOwner(port) {
  const rows = execFileSync('netstat.exe', ['-ano', '-p', 'tcp'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  return rows.split(/\r?\n/).filter(row => row.trim().startsWith('TCP')).map(row => row.trim().split(/\s+/))
    .filter(([, local, , state]) => local === `127.0.0.1:${port}` && state === 'LISTENING').map(row => Number(row.at(-1)));
}

async function connectDebugger(port, app) {
  const local = `127.0.0.1:${port}`;
  const target = await until(async () => {
    if (app.exitCode !== null || app.signalCode !== null) throw new Error('The isolated Desktop process exited before its window opened.');
    const owners = debugOwner(port);
    if (!owners.length) return null;
    assert.deepEqual(owners, [app.pid], 'Refusing to inspect a debugger owned by any other process.');
    let targets;
    try {
      const result = await fetch(`http://${local}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
      if (!result.ok) return null;
      targets = await result.json();
    } catch { return null; }
    return targets.find(item => item.type === 'page' && item.url?.startsWith('oc://'));
  }, 'the owned native window and debugger', 40_000);
  const socketURL = new URL(target.webSocketDebuggerUrl);
  assert(socketURL.protocol === 'ws:' && socketURL.host === local && socketURL.pathname.startsWith('/devtools/page/'),
    'Refusing a non-fixture debugger URL.');
  assert(!socketURL.username && !socketURL.password);
  const socket = new WebSocket(socketURL.href);
  await Promise.race([
    new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('Isolated Desktop debugger connection failed.')), { once: true });
    }),
    delay(6000).then(() => { if (socket.readyState !== WebSocket.OPEN) throw new Error('Isolated Desktop debugger did not connect.'); }),
  ]);
  let serial = 0;
  const waiting = new Map();
  socket.addEventListener('message', e => {
    const result = JSON.parse(e.data);
    const pending = waiting.get(result.id);
    if (!pending) return;
    waiting.delete(result.id);
    clearTimeout(pending.timer);
    if (result.error) pending.reject(new Error(`Isolated debugger command failed: ${pending.method}.`));
    else pending.resolve(result.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`Isolated debugger command timed out: ${method}.`)); }, 7000);
    waiting.set(id, { resolve, reject, timer, method });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error('An isolated Desktop fixture expression failed.');
    return result.result?.value;
  };
  return { call, evaluate, close: () => socket.close() };
}

function selectorClick(selector, label) {
  return `(() => {
    const visible = n => n.getBoundingClientRect().width > 0 && n.getBoundingClientRect().height > 0;
    const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).filter(n => visible(n) &&
      (${JSON.stringify(label ?? '')} === '' || n.innerText?.includes(${JSON.stringify(label ?? '')})));
    if (nodes.length !== 1 || nodes[0].disabled) return false;
    nodes[0].click();
    return true;
  })()`;
}

async function selectPanel(debug, seeded) {
  const { evaluate, call } = debug;
  const homeRow = `[data-component="home-session-row-container"][data-session-id="${seeded.managerID}"] button[data-component="home-session-row"]`;
  const tab = '[data-titlebar-tab-link]';
  await until(async () => await evaluate(selectorClick(homeRow, seeded.label)) || await evaluate(selectorClick(tab, seeded.label)),
    'the exact synthetic manager in the native home list or restored tab');

  if (!await evaluate(`!!document.querySelector('[data-crew-panel="rendered"]')`)) {
    await until(() => evaluate(`!!document.querySelector('[contenteditable="true"]')`), 'the native session composer');
    await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: 2, key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80 });
    await until(() => evaluate(`(() => {
      const input = document.querySelector('.command-palette input');
      if (!input) return false; input.focus(); return true;
    })()`), 'the native command palette');
    await call('Input.insertText', { text: 'Session Crew: open panel' });
    await until(() => evaluate(selectorClick('button.command-palette-row', 'Session Crew: open panel')), 'the Session Crew panel command');
  }
  await until(() => evaluate(`!!document.querySelector('[data-crew-panel="rendered"] [data-crew-status="ok"]')`), 'the rendered panel and scoped RPC');
}

async function stopWindow(app) {
  if (!app?.pid || app.exitCode !== null || app.signalCode !== null) return;
  const exit = once(app, 'close').then(() => true);
  // Same scope as upstream bench-startup.ts: only our owned child PID.
  const close = force => {
    try { execFileSync('taskkill.exe', ['/PID', String(app.pid), ...(force ? ['/F', '/T'] : [])], { stdio: 'ignore', timeout: 5000, windowsHide: true }); }
    catch { /* a concurrent normal exit is handled by the child exit check */ }
  };
  close(false);
  if (!await Promise.race([exit, delay(2900, false, { ref: false })])) close(true);
  assert(await Promise.race([exit, delay(5000, false, { ref: false })]), 'Only the isolated Desktop window may be stopped.');
}

export function inspectIsolatedRunWindow(options) {
  return inspectIsolatedPanelWindow(options, false);
}

export function inspectIsolatedAssignmentWindow(options) {
  assert.equal(options.cycle, 'assignment-cards');
  return inspectIsolatedPanelWindow(options, true);
}

async function inspectIsolatedPanelWindow({ root, executable, env, debugPort, seeded, cycle }, assignments) {
  const supervision = cycle === 'supervision-notice';
  if (supervision || assignments) {
    assert.equal(path.basename(root), 'home');
    assert.match(path.basename(path.dirname(root)), /^sc-activation-qualification-[a-zA-Z0-9]+$/);
    assert.equal(env.APPDATA, path.join(root, 'AppData', 'Roaming'));
    assert.equal(env.LOCALAPPDATA, path.join(root, 'AppData', 'Local'));
    assert.equal(env.SESSION_LINK_DATA_DIR, path.join(root, 'AppData', 'Local', 'Temp', 'opencode', 'crew-supervisor-fixture'));
    if (supervision) assert.equal(seeded.notice, 'Supervisor history: Ready for your decision. No approval was recorded.');
  } else {
    assert.match(path.basename(root), /^isolated-service-proof-[a-zA-Z0-9]+$/);
    assert(['before-restart', 'after-restart'].includes(cycle));
  }
  assert.equal(env.USERPROFILE, root);
  assert.equal(env.HOME, root);
  const graphicalRoot = path.join(root, 'desktop-test-root');
  // Scope first-launch onboarding to our synthetic profile; no user settings
  // or cached credentials are copied. The empty directory is the host's own
  // documented existing-state signal (main/storage/install-state.ts).
  fs.mkdirSync(path.join(graphicalRoot, 'desktop', 'opencode'), { recursive: true });
  const app = spawn(executable, [`--remote-debugging-port=${debugPort}`], {
    env: { ...env, OPENCODE_DESKTOP_TEST_ROOT: graphicalRoot }, cwd: root, stdio: 'ignore',
  });
  app.on('error', () => { /* missing PID or debugger readiness fails the fixture */ });
  let debug;
  const screenshot = path.join(root, `${cycle}.png`);
  try {
    assert(Number.isInteger(app.pid));
    debug = await connectDebugger(debugPort, app);
    await until(() => fs.existsSync(path.join(graphicalRoot, 'desktop', 'drafts.sqlite')), 'the isolated graphical profile');
    await selectPanel(debug, seeded);
    const { evaluate, call } = debug;
    if (assignments) {
      const observed = await inspectAssignmentCards(debug, seeded);
      const png = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const bytes = Buffer.from(png.data, 'base64');
      assert(bytes.length > 5000);
      fs.writeFileSync(screenshot, bytes, { flag: 'wx' });
      return { ...observed, desktopPID: app.pid, screenshot, screenshotSha256: createHash('sha256').update(bytes).digest('hex') };
    }
    await until(() => evaluate(selectorClick('button[data-crew-view="runs"]')), 'the Runs tab');
    const snapshot = await until(() => evaluate(`(() => {
      const panel = document.querySelector('[data-crew-panel="rendered"][data-crew-current-view="runs"]');
      if (!panel || !panel.querySelector('[data-crew-status="ok"]')) return null;
      const card = Array.from(panel.querySelectorAll('[data-crew-run]')).find(n => n.dataset.crewRun === ${JSON.stringify(seeded.runID)});
      if (!card) return null;
      const note = panel.querySelector('[data-crew-notes="present"]');
      const dims = note?.getBoundingClientRect();
      const noteInViewport = dims && dims.width > 0 && dims.height > 0 && dims.x >= 0 && dims.y >= 0 && dims.right <= innerWidth && dims.bottom <= innerHeight;
      const noteExact = noteInViewport && note.innerText.trim() === ${JSON.stringify(seeded.notice ?? '')};
      if (${supervision} && !noteExact) return null;
      return { visible: document.visibilityState === 'visible' && card.getBoundingClientRect().width > 0 && card.getBoundingClientRect().height > 0,
        outputPresent: ${JSON.stringify(seeded.outputs.map(x => x.output))}.every(label => card.innerText.includes(label)),
        workerIDs: Array.from(card.querySelectorAll('[data-crew-open]')).map(n => n.dataset.crewOpen),
        prepared: card.innerText.includes('[prepared]'), privateBriefShown: panel.innerText.includes(${JSON.stringify(seeded.marker)}),
        ready: card.innerText.includes('[ready for decision (not accepted work, not human approval)]'), noticeVisible: !!noteExact,
        views: Array.from(panel.querySelectorAll('[data-crew-view]')).map(n => n.dataset.crewView) };
    })()`), 'the exact run card in the real Desktop');
    assert(snapshot.visible && snapshot.outputPresent && !snapshot.privateBriefShown);
    assert(supervision ? snapshot.ready && snapshot.noticeVisible : snapshot.prepared);
    assert.deepEqual(snapshot.workerIDs, seeded.workers);
    assert.deepEqual(snapshot.views, ['attention', 'active', 'runs', 'workers']);
    const png = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const bytes = Buffer.from(png.data, 'base64');
    assert(bytes.length > 5000);
    fs.writeFileSync(screenshot, bytes, { flag: 'wx' });
    return { cycle, desktopPID: app.pid, exactFixtureRunRendered: true, panelButtons: snapshot.views,
      ...(supervision ? { noticeVisible: true, readyForDecision: true } : {}),
      screenshot, screenshotSha256: createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    if (debug) {
      // On failure retain only the explicitly isolated window's screenshot,
      // not global Desktop state or a different process's screen.
      try {
        const png = await debug.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        fs.writeFileSync(path.join(root, `${cycle}-failed.png`), Buffer.from(png.data, 'base64'), { flag: 'wx' });
      } catch {}
    }
    throw error;
  } finally { debug?.close(); await stopWindow(app); }
}

async function inspectAssignmentCards({ evaluate }, seeded) {
  const { review, blocked, waiting, omitted } = seeded;
  const limits = `(() => {
    const panel = document.querySelector('[data-crew-panel="rendered"]');
    const rows = panel?.querySelector('[data-crew-rows="present"]');
    if (!panel || !rows || !panel.querySelector('[data-crew-status="ok"]')) return null;
    const pick = id => Array.from(rows.querySelectorAll('[data-crew-assignment]')).find(n => n.dataset.crewAssignment === id);
    const details = n => n?.querySelector('[data-crew-assignment-details]');
    const view = panel.dataset.crewCurrentView;
    const first = pick(${JSON.stringify(review.assignment)}), second = pick(${JSON.stringify(blocked.assignment)}),
      queued = pick(${JSON.stringify(waiting.assignment)});
    const rect = rows.getBoundingClientRect();
    const selected = panel.querySelector('[data-crew-view][aria-pressed="true"]');
    const unselected = panel.querySelector('[data-crew-view][aria-pressed="false"]');
    const prev = panel.querySelector('[data-crew-action="previous"]');
    const next = panel.querySelector('[data-crew-action="next"]');
    return { view, shown: document.visibilityState === 'visible' && rect.width>0 && rect.height>0,
      fits: rows.scrollWidth<=rows.clientWidth+1,
      groups: Array.from(rows.querySelectorAll('[data-crew-work-group]')).map(n=>n.dataset.crewWorkGroup),
      review: first?.innerText.includes('Review the submission'), blocked: second?.innerText.includes('Check the blocker'),
      detailsOpen: details(first)?.open,
      exactReferencesVisible: !!first && first.innerText.includes(${JSON.stringify(review.assignment)}) && first.innerText.includes(${JSON.stringify(review.attempt)}),
      explicitWorkerLink: first?.querySelector('[data-crew-open]')?.innerText === 'Open worker',
      reportPath: first?.innerText.includes('Use the assignment ID below in the manager chat to read the report.'),
      pickup: queued?.innerText.includes('Waiting for pickup'),
      selectedStyle: !!selected && !!unselected && getComputedStyle(selected).backgroundColor!==getComputedStyle(unselected).backgroundColor,
      disabledPagingStyle: !!prev?.disabled && !!next?.disabled && Number(getComputedStyle(prev).opacity)<1 && Number(getComputedStyle(next).opacity)<1,
      privateTextPresent: ${JSON.stringify(omitted)}.some(s=>panel.textContent.includes(s)) };
  })()`;
  const attention = await until(async () => {
    const state = await evaluate(limits);
    return state?.view === 'attention' && state.review && state.blocked ? state : null;
  }, 'review and blocked cards');
  assert(attention.shown && attention.fits && attention.explicitWorkerLink && attention.reportPath);
  assert(attention.selectedStyle && attention.disabledPagingStyle);
  assert(!attention.privateTextPresent && !attention.detailsOpen && !attention.exactReferencesVisible);
  assert.deepEqual(attention.groups, ['review', 'blocked']);

  const detailSelector = `[data-crew-assignment=${JSON.stringify(review.assignment)}] [data-crew-assignment-details] summary`;
  await until(() => evaluate(selectorClick(detailSelector, 'Assignment details')), 'the exact review card details');
  await until(async () => {
    const state = await evaluate(limits);
    return state?.detailsOpen && state.exactReferencesVisible && state.fits && !state.privateTextPresent;
  }, 'visible full assignment and attempt references');

  await until(() => evaluate(selectorClick('button[data-crew-view="active"]')), 'the Active assignments tab');
  const active = await until(async () => {
    const state = await evaluate(limits);
    return state?.view === 'active' && state.pickup ? state : null;
  }, 'admitted assignment waiting for pickup');
  assert(active.shown && active.fits && !active.privateTextPresent);
  await until(() => evaluate(selectorClick('button[data-crew-view="attention"]')), 'return to Attention');
  await until(async () => {
    const state = await evaluate(limits);
    return state?.view === 'attention' && state.review && state.blocked && state.fits && !state.detailsOpen;
  }, 'the restored Attention board for the screenshot');
  return { actualDesktopCards: true, groups: attention.groups, expandedReferences: true,
    nativeWorkerLabel: true, waitingForPickup: true, panelHasNoHorizontalOverflow: true, privateTextAbsent: true,
    selectedViewIsVisuallyDistinct: true, disabledPagingIsVisuallyDistinct: true };
}
