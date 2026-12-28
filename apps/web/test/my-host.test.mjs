import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { randomBytes } from 'node:crypto';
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
const validId = () => randomBytes(16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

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
  await bindings[0].request('/v1/desktop/creation-attachments?id=operation&attachmentId=file', null);
  assert.equal(JSON.parse(calls[2].options.body).path, '/v1/desktop/creation-attachments');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer server-bridge-token-123456');
  assert.equal(JSON.parse(calls[1].options.body).path, '/v1/replies/status');
  await assert.rejects(bindings[0].request('/v1/arbitrary', null), /不支持此操作/);
});

test('My Host bridge reports an explicit unavailable contract when Phone routes are absent', async () => {
  const bridge = createMyHostBridge({
    baseUrl: 'https://bridge.example',
    token: 'server-bridge-token-123456',
    fetchImpl: async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }),
  });
  await assert.rejects(
    bridge.authorized({ ownerId: 'owner', clientId: 'client' }),
    error => error?.status === 503 &&
      error?.code === 'MY_HOST_PHONE_UNAVAILABLE' &&
      error.message === 'My Host 手机授权接口尚未上线',
  );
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

test('My Host route keeps the full target and rechecks the original operation receipt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'my-host-route-test-'));
  const host = target();
  const threadId = validId();
  const operationId = validId();
  const calls = [];
  let identity;
  const binding = {
    ownerId: '',
    clientId: '',
    grantId: randomUUID(),
    name: '电脑 A',
    authorized: true,
    expiresAt: Date.now() + 600000,
    online: true,
    canControl: true,
    target: host,
    capabilities: ['reply', 'events'],
    request: async (path, body) => {
      calls.push({ path, body });
      if (path === '/v1/workspace') {
        return {
          hostId: host.hostId,
          readTarget: host,
          runtimeConnected: true,
          capabilities: ['reply', 'events'],
          projects: [],
          threads: [{
            id: threadId,
            hostId: host.hostId,
            title: '测试对话',
            projectId: null,
            updatedAt: new Date().toISOString(),
            archived: false,
            canControl: true,
            preview: '已有回复',
          }],
        };
      }
      if (path.startsWith('/v1/history')) {
        return {
          hostId: host.hostId,
          threadId,
          readTarget: host,
          messages: [
            { id: randomUUID(), role: 'user', text: '上一条' },
            { id: randomUUID(), role: 'assistant', text: '已有回复' },
          ],
          runtime: { state: 'idle' },
        };
      }
      if (path.startsWith('/v1/replies?') || path === '/v1/replies') {
        assert.equal(body.hostId, host.hostId);
        assert.equal(body.threadId, threadId);
        assert.equal(body.target.hostId, host.hostId);
        assert.equal(body.clientMessageId, operationId);
        return { hostId: host.hostId, threadId, clientMessageId: operationId, state: 'accepted', turnId: 'turn-1' };
      }
      if (path.startsWith('/v1/replies/status')) {
        return {
          version: 2,
          hostId: host.hostId,
          threadId,
          clientMessageId: operationId,
          status: 'accepted',
          target: host,
          observedAt: new Date().toISOString(),
          evidence: null,
          capturedTarget: host,
          fingerprintVersion: null,
          fingerprint: null,
          receipt: {
            hostId: host.hostId,
            threadId,
            clientMessageId: operationId,
            state: 'accepted',
            turnId: 'turn-1',
            error: null,
          },
        };
      }
      throw new Error(`unexpected path ${path}`);
    },
  };
  const provider = {
    async authorized(value) {
      identity ||= value;
      binding.ownerId = value.ownerId;
      binding.clientId = value.clientId;
      return identity.ownerId === value.ownerId && identity.clientId === value.clientId ? [binding] : [];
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
  const request = (path, method = 'GET', data) => fetch(origin + path, {
    method,
    headers: {
      Cookie: cookie,
      ...(method === 'GET' ? {} : { Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }),
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(data || {}) }),
  });
  const login = await fetch(origin + '/api/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'test-pass' }),
  });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = (await login.json()).csrf;
  const devices = await (await request('/api/devices')).json();
  const id = devices.devices[0].id;

  const list = await request(`/api/devices/${id}/threads`);
  assert.equal(list.status, 200);
  assert.equal((await list.json()).threads[0].id, threadId);

  const history = await request(`/api/devices/${id}/threads/${threadId}`);
  assert.equal(history.status, 200);
  assert.equal((await history.json()).messages.length, 2);

  const sent = await request(`/api/devices/${id}/threads/${threadId}/send`, 'POST', {
    requestId: operationId,
    text: '继续',
    mode: 'auto',
  });
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).result.turnId, 'turn-1');

  const status = await request(`/api/devices/${id}/commands/${operationId}?threadId=${threadId}`);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).result.turnId, 'turn-1');
  assert.ok(calls.some(call => call.path.startsWith('/v1/replies?')));
  assert.ok(calls.some(call => call.path.startsWith('/v1/replies/status')));
});
