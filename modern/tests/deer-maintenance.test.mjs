import test from 'node:test';
import assert from 'node:assert/strict';
import { MaintenanceClient } from '../src/lib/deer/maintenance.ts';
import { centralTime } from '../src/lib/deer/time.ts';
class Element {
  value = ''; textContent = ''; disabled = false; title = ''; listeners = {};
  addEventListener(name, fn) { this.listeners[name] = fn; }
}
function elements() { return Object.fromEntries(['key','unlock','lock','notice','ir','detection','lease','irOn','irOff','detectionOn','detectionOff','irReason','detectionReason'].map(x => [x, new Element()])); }
const flush = () => new Promise(resolve => setImmediate(resolve));
function status(client, changes = {}) {
  return { ok: true, maintenance: { available: true, context_id: 'c'.repeat(32), lease_owner: null,
    lease_remaining_s: 0, ir_timeout_seconds: 20, ir_remaining_s: 20, ir_enabled: false, detection_enabled: false,
    capabilities: { ir: { can_enable: true, can_disable: true, reason: '' }, detection: { can_enable: true, can_disable: true, reason: '' } }, ...changes } };
}
test('controls stay locked without operator authorization and send only explicit maintenance requests', async () => {
  const original = globalThis.fetch, e = elements(), calls = [];
  const client = new MaintenanceClient(e);
  let current = status(client);
  globalThis.fetch = async (url, options) => {
    calls.push([url, options]);
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      if (body.command === 'maintenance-ir') current = status(client, { ir_enabled: body.enabled, lease_owner: client.clientId, lease_remaining_s: 30 });
    }
    return { ok: true, status: 200, json: async () => current };
  };
  try {
    client.context('https://node.example/api/v1', true, true);
    await client.command('maintenance-ir', true);
    assert.equal(calls.length, 0); assert.equal(e.irOn.disabled, true);
    e.key.value = 'private-operator-key';
    e.unlock.listeners.click(); await flush();
    assert.equal(e.key.value, '', 'input is cleared after unlock');
    assert.equal(e.irOn.disabled, false);
    await client.command('maintenance-ir', true); await flush();
    const request = calls.find(([, x]) => x.method === 'POST')[1];
    const body = JSON.parse(request.body);
    assert.equal(body.command, 'maintenance-ir'); assert.equal(body.enabled, true);
    assert.equal(body.context_id, 'c'.repeat(32)); assert.equal(body.sequence, 1);
    assert.equal(request.headers.Authorization, 'Bearer private-operator-key');
    assert.ok(!JSON.stringify(body).includes('private-operator-key'));
    assert.ok(!calls.some(([url]) => url.includes('private-operator-key')));
    assert.equal(e.ir.textContent, 'ON · ESP confirmed · 20 s left');
    client.context('https://node.example/api/v1', false, false);
    await flush();
    assert.equal(client.key, ''); assert.equal(e.irOn.disabled, true);
    assert.ok(calls.some(([, x]) => x.body && JSON.parse(x.body).command === 'maintenance-release'));
  } finally { client.close(); globalThis.fetch = original; }
});
test('a failed command is not retried and other operators cannot change leased outputs', async () => {
  const original = globalThis.fetch, e = elements(), client = new MaintenanceClient(e);
  let writes = 0;
  globalThis.fetch = async (url, options) => {
    if (options.method === 'POST') { writes++; throw new Error('Outcome unknown'); }
    return { ok: true, status: 200, json: async () => status(client) };
  };
  try {
    client.context('https://node.example/api/v1', true, true); client.key = 'key';
    await client.refresh();
    await client.command('maintenance-detection', true); await flush();
    assert.equal(writes, 1); assert.match(e.notice.textContent, /unconfirmed/);
    client.current = status(client, { detection_enabled: null }).maintenance; client.paint();
    assert.equal(e.detection.textContent, 'UNKNOWN', 'an unacknowledged state must not look OFF');
    client.current = status(client, { lease_owner: 'other' }).maintenance; client.paint();
    assert.equal(e.detectionOn.disabled, true); assert.equal(e.irOff.disabled, true);
  } finally { client.current = null; client.close(); globalThis.fetch = original; }
});
test('Central Time follows Chicago daylight saving and handles missing timestamps', () => {
  assert.match(centralTime('2026-01-15T18:00:00Z'), /12:00:00 PM.*CST/);
  assert.match(centralTime('2026-07-15T18:00:00Z'), /01:00:00 PM.*CDT/);
  assert.equal(centralTime(null), '—'); assert.equal(centralTime('invalid'), '—');
});

test('IR is a fixed-time test and is not renewed by the dashboard', async () => {
  const originalFetch = globalThis.fetch, originalInterval = globalThis.setInterval;
  const intervals = [], calls = [];
  globalThis.setInterval = (callback, ms) => { intervals.push([callback, ms]); return originalInterval(() => {}, 3600000); };
  const e = elements(), client = new MaintenanceClient(e);
  globalThis.fetch = async (url, options) => {
    calls.push([url, options]);
    return { ok: true, status: 200, json: async () => status(client, { ir_enabled: true, lease_owner: client.clientId }) };
  };
  try {
    client.context('https://node.example/api/v1', true, true); client.key = 'key';
    client.current = status(client, { ir_enabled: true, lease_owner: client.clientId }).maintenance;
    intervals.find(([, ms]) => ms === 10000)[0](); await flush();
    assert.equal(calls.length, 0, 'IR alone must never issue a renewal');
    client.current.ir_timeout_seconds = undefined; client.current.ir_enabled = false; client.paint();
    assert.equal(e.irOn.disabled, true, 'older node semantics must not enable the 20-second test');
  } finally { client.current = null; client.close(); globalThis.fetch = originalFetch; globalThis.setInterval = originalInterval; }
});
