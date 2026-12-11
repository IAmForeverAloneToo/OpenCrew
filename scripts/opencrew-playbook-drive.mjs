// Deterministic simulated provider for the owned Windows service. This only
// connects to a PID-verified loopback Drive listener in the private fixture.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once, EventEmitter } from 'node:events';

export async function connectPlaybookDrive(host) {
  const socket = new WebSocket(host.playbookEndpoint());
  const events = new EventEmitter();
  const requests = [];
  let rpcNumber = 0, protocolFailure;
  socket.addEventListener('message', ({ data }) => {
    try {
      assert.equal(typeof data, 'string');
      const event = JSON.parse(data);
      if (event.method === 'llm.request') { requests.push(event.params); events.emit('provider'); }
      else if (Number.isSafeInteger(event.id)) events.emit(`reply:${event.id}`, event);
    } catch (error) { protocolFailure = error; }
  });
  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(8_000) });
    const call = async (method, params) => {
      if (protocolFailure) throw protocolFailure;
      const id = ++rpcNumber;
      const reply = once(events, `reply:${id}`, { signal: AbortSignal.timeout(8_000) });
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }));
      const [result] = await reply;
      assert(!result.error, `Private Drive refused ${method}: ${result.error?.code ?? 'unknown'}`);
      return result.result;
    };
    const handshake = await call('simulation.handshake', { client: { name: 'crew-playbook-fixture', version: '1' },
      expectedRole: 'backend', offeredVersions: [1], requiredCapabilities: ['llm.attach', 'llm.request'], optionalCapabilities: [] });
    assert.equal(handshake.role, 'backend');
    assert.equal(handshake.protocolVersion, 1);
    assert.equal(handshake.server.version, '2.2.5');
    assert.deepEqual(await call('llm.attach'), { attached: true });
    async function next() {
      if (!requests.length) await once(events, 'provider', { signal: AbortSignal.timeout(15_000) });
      if (protocolFailure) throw protocolFailure;
      const request = requests.shift();
      assert.match(request.id, /^inv_\d+$/);
      assert.equal(request.url, 'https://api.openai.com/v1/chat/completions');
      assert.equal(request.body?.model, 'crew-fixture-model');
      return request;
    }
    async function chunk(id, items, reason) {
      assert.deepEqual(await call('llm.chunk', { id, items }), { ok: true });
      assert.deepEqual(await call('llm.finish', { id, reason }), { ok: true });
    }
    return Object.freeze({
      close() { socket.close(); },
      async answer(text) { const request = await next(); await chunk(request.id, [{ type: 'textDelta', text }], 'stop'); },
      async useTool(name, input) {
        const request = await next();
        assert(request.body?.tools?.some(spec => spec.function?.name === name), `Fixture model did not receive ${name}.`);
        await chunk(request.id, [
          { type: 'toolInputStart', index: 0, id: `call_${randomUUID().replaceAll('-', '')}`, name },
          { type: 'toolInputDelta', index: 0, text: JSON.stringify(input) },
        ], 'tool-calls');
      },
    });
  } catch (error) { socket.close(); throw error; }
}
