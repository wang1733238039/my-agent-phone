import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/server.mjs';
import { createMyHostBridge } from '../src/my-host-bridge.mjs';
import { hashPassword } from '../src/config.mjs';
import { listenForFetch } from './helpers/http.mjs';

const target = () => ({
  agentId: 'codex',
  hostId: randomUUID(),
  workspaceId: randomUUID(),
  runtimeId: 'desktop-runtime',
});

test('My Host bridge keeps the server token private and forwards only allowlisted routes', async () => {
  const calls = [];
  const bridge = createMyHostBridge({
    baseUrl: 'https://bridge.example',
    token: 'server-bridge-token-123456',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.includes('/authorizations?')) return new Response(JSON.stringify({
        version: 1,
        bindings: [{
          ownerId: 'owner', clientId: 'client', grantId: 'grant',
          name: '测试电脑', authorized: true, expiresAt: Date.now() + 60000,
          online: true, canControl: true, target: target(), capabilities: ['reply'],
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      return new Response(JSON.stringify({ result: { hostId: 'host' } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  const bindings = await bridge.authorized({ ownerId: 'owner', clientId: 'client' });
  assert.equal(bindings.length, 1);
  const result = await bindings[0].request('/v1/replies/status?hostId=host&id=message', null);
  assert.deepEqual(result, { hostId: 'host' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer server-bridge-token-123456');
  assert.equal(JSON.parse(calls[1].options.body).path, '/v1/replies/status');
  await assert.rejects(bindings[0].request('/v1/arbitrary', null), /不支持此操作/);
});

test('My Host web mode supports per-browser pairing, rename and revoke without legacy fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'my-host-web-test-'));
  let identity;
  let binding;
  let revoked = false;
  const makeBinding = (name = '电脑 A') => ({
    ownerId: identity.ownerId, clientId: identity.clientId, grantId: randomUUID(),
    name, authorized: true, expiresAt: Date.now() + 600000, online: true, canControl: true,
    target: target(), capabilities: ['reply', 'events'],
    request: async () => ({ hostId: binding.target.hostId, readTarget: binding.target }),
  });
  const provider = {
    async authorized(value) {
      identity ||= value;
      return !revoked && binding && binding.ownerId === value.ownerId && binding.clientId === value.clientId ? [binding] : [];
    },
    async pair(value, input) {
      assert.equal(input.platform, 'web');
      assert.equal(input.code, 'PAIR-123');
      identity = value;
      binding = makeBinding(input.name || '电脑 A');
      return binding;
    },
    async rename(value, grantId, name) {
      assert.equal(value.clientId, identity.clientId);
      assert.equal(grantId, binding.grantId);
      binding.name = name;
    },
    async revoke(value, grantId) {
      assert.equal(value.clientId, identity.clientId);
      assert.equal(grantId, binding.grantId);
      revoked = true;
    },
  };
  const app = createApp({
    myHost: provider,
    database: join(dir, 'web.sqlite'),
    username: 'admin',
    passwordHash: hashPassword('test-pass'),
    agentToken: 'unused',
    controlsEnabled: true,
  });
  const origin = await listenForFetch(app.server);
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  let cookie, csrf;
  const request = (path, body) => fetch(origin + path, {
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }),
    },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  const login = await request('/api/login', { username: 'admin', password: 'test-pass' });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = (await login.json()).csrf;

  let devices = await (await request('/api/devices')).json();
  assert.deepEqual(devices.devices, []);
  assert.equal(devices.myHostCapabilities.pair, true);

  const paired = await request('/api/device-pairings/claim', { code: 'PAIR-123', name: '手机授权电脑', platform: 'web' });
  assert.equal(paired.status, 201);
  devices = await (await request('/api/devices')).json();
  assert.equal(devices.devices.length, 1);
  assert.equal(devices.devices[0].name, '手机授权电脑');
  const id = devices.devices[0].id;

  assert.equal((await request(`/api/devices/${id}/rename`, { name: '改名后的电脑' })).status, 200);
  devices = await (await request('/api/devices')).json();
  assert.equal(devices.devices[0].name, '改名后的电脑');
  assert.equal((await request(`/api/devices/${id}/revoke`, {})).status, 200);
  devices = await (await request('/api/devices')).json();
  assert.deepEqual(devices.devices, []);
  assert.equal((await request('/api/device-pairings', {})).status, 404);
});
