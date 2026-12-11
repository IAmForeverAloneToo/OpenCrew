import assert from 'node:assert/strict';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

// Run the trusted, byte-verified hosted bundle with the real RPC handler and
// a minimal DOM/GUI SDK stand-in. This does not claim visual Electron coverage.
export async function readCrewPanelViaRenderer({ code, pluginID, session, request, view, targetInput, expectedMethod }) {
  const makeNode = tag => ({
    tag, children: [], attrs: {}, listeners: {}, textContent: '', value: '', checked: false,
    appendChild(node) { this.children.push(node); return node; },
    removeChild(node) { this.children.splice(this.children.indexOf(node), 1); },
    addEventListener(event, listener) { this.listeners[event] = listener; },
    setAttribute(key, value) { this.attrs[key] = String(value); },
    removeAttribute(key) { delete this.attrs[key]; },
  });
  const sdk = { Plugin: { define: x => x }, Panel: { id: 'panel' }, Command: { id: 'command' }, MenuItem: { id: 'menu' } };
  const loaded = { exports: {} };
  const entries = [];
  const calls = [];
  const replies = [];
  const server = { id: 'paired-open-code', client: { rpc(definition) {
    assert.equal(definition.id, `${pluginID}.crew-panel`);
    return Object.fromEntries(Object.keys(definition.methods).map(method => [method, async (input, options) => {
      calls.push({ method, input, options });
      const pending = Promise.resolve().then(() => request(input, options, method));
      // Track completion even for delayed HTTP replies. A single event-loop
      // turn is only sufficient for the older synchronous CLI adapter.
      replies.push(pending.then(() => true, () => true));
      return pending;
    }]));
  } } };
  const require = id => { assert.equal(id, '@opencode/plugin/gui'); return sdk; };
  // Pass a lexical document binding rather than overwriting a process global.
  new Function('require', 'module', 'exports', 'document', code)(require, loaded, loaded.exports, { createElement: makeNode });
  loaded.exports.default.setup({
    id: pluginID, add: (registry, value) => entries.push({ registry, value }),
    client: { rpc: () => assert.fail('the global window client must not be used for a scoped request') },
  });
  const entry = entries.find(x => x.registry === sdk.Panel);
  assert(entry, 'the bundle must register its read-only panel');
  const root = entry.value.render({ session: { id: session.id, location: session.location, server }, tab: {}, screen: {} });
  await setImmediate();
  const find = (node, match) => match(node) ? node : node.children.map(child => find(child, match)).find(Boolean);
  if (view) {
    const selected = find(root, node => node.attrs['data-crew-view'] === view);
    assert(selected, `the panel must expose the ${view} view`);
    assert.equal(typeof selected.listeners.click, 'function');
    if (view !== 'attention') selected.listeners.click(); // attention is the initial view
    await setImmediate();
  }
  const expectedOptions = { location: { directory: session.location.directory } };
  for (const call of calls) {
    assert.equal(call.input.manager, session.id);
    assert.deepEqual(call.options, expectedOptions);
  }
  assert.deepEqual(calls.at(-1), {
    method: expectedMethod ?? 'crewState',
    input: targetInput ?? { manager: session.id, limit: 25 },
    options: expectedOptions,
  });
  if (!view) assert.equal(calls.length, 1);
  assert(await Promise.race([replies.at(-1), delay(12_000, false, { ref: false })]), 'the routed RPC did not return');
  await setImmediate();
  assert.equal(find(root, node => node.attrs['data-crew-status'])?.attrs['data-crew-status'], 'ok', 'the staged renderer must display the native response');
  return root;
}
