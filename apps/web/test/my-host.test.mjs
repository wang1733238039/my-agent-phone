import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { createApp } from '../src/server.mjs';
import { createMyHostBridge } from '../src/my-host-bridge.mjs';
import { myHostDirectory } from '../src/my-host.mjs';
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
  const hostTarget = target();
  const inspection = {
    version: 2, hostId: hostTarget.hostId, target: hostTarget, clientMessageId: 'message',
    threadId: 'thread', status: 'confirming', observedAt: new Date().toISOString(),
    evidence: null, capturedTarget: hostTarget, fingerprintVersion: null, fingerprint: null, receipt: null,
  };
  const secrets = new Map();
  const secretStore = {
    get: key => secrets.get([key.ownerId, key.clientId, key.grantId].join(':')),
    set: (key, value) => secrets.set([key.ownerId, key.clientId, key.grantId].join(':'), value),
    delete: key => secrets.delete([key.ownerId, key.clientId, key.grantId].join(':')),
  };
  const bridge = createMyHostBridge({
    baseUrl: 'https://bridge.example',
    token: 'server-bridge-token-123456',
    secretStore,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/authorizations')) return new Response(JSON.stringify({
        version: 1,
        bindings: [{
          ownerId: 'owner', clientId: 'client', grantId: 'grant',
          name: '测试电脑', authorized: true, expiresAt: Date.now() + 60000,
          online: true, canControl: true, target: hostTarget, capabilities: ['reply'],
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/pairing/claim')) return new Response(JSON.stringify({
        version: 1,
        grant: {
          ownerId: 'owner', clientId: 'client', grantId: 'grant',
          name: '测试电脑', expiresAt: new Date(Date.now() + 60000).toISOString(),
          target: hostTarget, platform: 'web', state: 'active', revokedAt: null,
        },
        grantSecret: 'g'.repeat(43),
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/phone/grants/grant/request' && options.method === 'GET') {
        return new Response(JSON.stringify({
          version: 1,
          hostId: hostTarget.hostId,
          grantId: 'grant',
          clientOperationId: 'message',
          clientMessageId: 'message',
          threadId: 'thread',
          state: 'accepted',
          replyInspection: inspection,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/phone/grants/grant/request' && options.method === 'POST') {
        const envelope = JSON.parse(options.body);
        return new Response(JSON.stringify({
          version: 1,
          hostId: hostTarget.hostId,
          grantId: 'grant',
          clientOperationId: envelope.query.clientOperationId,
          clientMessageId: envelope.query.clientMessageId,
          threadId: envelope.query.threadId,
          state: 'accepted',
          replyInspection: {
            version: 2,
            hostId: envelope.query.hostId,
            threadId: envelope.query.threadId,
            clientMessageId: envelope.query.clientMessageId,
            status: 'accepted',
            target: hostTarget,
            observedAt: new Date().toISOString(), evidence: null, capturedTarget: hostTarget,
            fingerprintVersion: null, fingerprint: null, receipt: null,
          },
          error: null,
          retry: false,
          receipt: {
            hostId: envelope.query.hostId,
            threadId: envelope.query.threadId,
            clientMessageId: envelope.query.clientMessageId,
            state: 'accepted',
            turnId: 'turn-1',
            error: null,
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ result: { hostId: 'host' } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  const paired = await bridge.pair({ ownerId: 'owner', clientId: 'client' }, { code: 'PAIR' });
  const bindings = await bridge.authorized({ ownerId: 'owner', clientId: 'client' });
  assert.equal(bindings.length, 1);
  const result = await paired.request(
    `/v1/replies/status?hostId=${hostTarget.hostId}&target=${encodeURIComponent(JSON.stringify(hostTarget))}` +
      '&threadId=thread&clientMessageId=message&clientOperationId=message',
    null,
  );
  assert.deepEqual(result, inspection);
  const sent = await paired.request(
    `/v1/replies?hostId=${hostTarget.hostId}&target=${encodeURIComponent(JSON.stringify(hostTarget))}`,
    {
      hostId: hostTarget.hostId,
      target: hostTarget,
      threadId: 'thread-send',
      clientMessageId: 'message-send',
      text: '继续',
      attachmentIds: [],
      mode: 'next-turn',
    },
  );
  assert.equal(sent.turnId, 'turn-1');
  await assert.rejects(
    paired.request('/v1/desktop/creation-attachments?id=operation&attachmentId=file', null),
    /尚未上线/,
  );
  assert.equal(calls.length, 4);
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.equal(calls[1].options.headers.Authorization, 'Bearer server-bridge-token-123456');
  assert.equal(calls[2].options.method, 'GET');
  assert.equal(JSON.parse(calls[3].options.body).path, '/v1/replies');
  assert.equal(calls[2].options.headers.Authorization, 'Phone ' + 'g'.repeat(43));
  await assert.rejects(paired.request('/v1/arbitrary', null), /不支持此操作/);
  const restarted = createMyHostBridge({
    baseUrl: 'https://bridge.example',
    token: 'server-bridge-token-123456',
    secretStore,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/authorizations')) return new Response(JSON.stringify({
        version: 1,
        bindings: [{
          ownerId: 'owner', clientId: 'client', grantId: 'grant',
          name: '测试电脑', authorized: true, expiresAt: Date.now() + 60000,
          online: true, canControl: true, target: hostTarget, capabilities: ['reply'],
        }],
      }), { status: 200 });
      const parsed = new URL(url);
      const query = parsed.searchParams;
      return new Response(JSON.stringify({
        version: 1,
        hostId: hostTarget.hostId,
        grantId: 'grant',
        clientOperationId: query.get('clientOperationId'),
        clientMessageId: query.get('clientMessageId'),
        threadId: query.get('threadId'),
        state: 'accepted',
        replyInspection: inspection,
      }), { status: 200 });
    },
  });
  const restored = (await restarted.authorized({ ownerId: 'owner', clientId: 'client' }))[0];
  assert.deepEqual(
    await restored.request(
      `/v1/replies/status?hostId=${hostTarget.hostId}&target=${encodeURIComponent(JSON.stringify(hostTarget))}` +
        '&threadId=thread&clientMessageId=message&clientOperationId=message',
      null,
    ),
    inspection,
  );
  assert.equal(calls.at(-1).options.headers.Authorization, 'Phone ' + 'g'.repeat(43));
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

test('a missing pairing code is actionable and unknown upstream diagnostics stay private', async () => {
  const identity = { ownerId: 'owner', clientId: 'client' };
  const replies = [
    [404, 'PHONE_PAIRING_NOT_FOUND'],
    [410, 'PHONE_GRANT_REVOKED'],
    [404, 'PHONE_ROUTE_NOT_FOUND'],
    [500, 'private upstream detail'],
  ];
  const bridge = createMyHostBridge({
    baseUrl: 'https://bridge.example', token: 'server-bridge-token-123456',
    fetchImpl: async () => {
      const [status, error] = replies.shift();
      return Response.json({ error }, { status });
    },
  });
  await assert.rejects(bridge.pair(identity, { code: 'missing' }), /配对码无效/);
  await assert.rejects(bridge.rename(identity, 'grant', '电脑'), /已撤销/);
  await assert.rejects(bridge.revoke(identity, 'grant'), /尚不支持此手机授权操作/);
  await assert.rejects(bridge.authorized(identity), /^Error: My Host bridge 请求失败$/);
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

  const paired = await request('/api/device-pairings/claim', { code: 'PAIR-123', name: '手机授权电脑', platform: 'android' });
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
    capabilities: ['reply', 'events', 'workspace.read', 'history.read'],
    request: async (path, body) => {
      calls.push({ path, body });
      if (path === '/v1/workspace') {
        return {
          hostId: host.hostId,
          readTarget: host,
          runtimeConnected: true,
          capabilities: ['reply', 'events', 'workspace.read', 'history.read'],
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
        const query = new URL(path, 'https://phone.test').searchParams;
        assert.equal(query.get('clientMessageId'), operationId);
        assert.equal(query.get('clientOperationId'), operationId);
        assert.equal(query.has('id'), false);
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

  const beforeLookup = calls.length;
  const status = await request(`/api/devices/${id}/commands/${operationId}?threadId=${threadId}`);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).result.turnId, 'turn-1');
  assert.ok(calls.some(call => call.path.startsWith('/v1/replies?')));
  assert.deepEqual(calls.slice(beforeLookup).map(call => call.path.split('?')[0]), ['/v1/replies/status']);
});

test('My Host Phone grant without read capabilities fails clearly while original receipt lookup stays available', async () => {
  const host = target();
  const threadId = validId();
  const operationId = validId();
  const calls = [];
  const binding = {
    ownerId: 'owner-read-boundary',
    clientId: '',
    grantId: randomUUID(),
    name: '授权电脑',
    authorized: true,
    expiresAt: Date.now() + 600000,
    online: false,
    canControl: true,
    target: host,
    capabilities: ['reply'],
    request: async path => {
      calls.push(path);
      assert.match(path, /^\/v1\/replies\/status\?/);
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
          turnId: 'turn-read-boundary',
          error: null,
        },
      };
    },
  };
  const directory = await myHostDirectory({
    authorized: async identity => {
      binding.clientId = identity.clientId;
      return [binding];
    },
  }, binding.ownerId, 'session-read-boundary');
  const id = directory.devices[0].id;

  await assert.rejects(
    directory.route(id, 'GET', '/threads', new URLSearchParams(), null, true, () => true),
    error => error.status === 409 && /尚未开放.*电脑目录读取/.test(error.message),
  );
  assert.equal(calls.length, 0);

  const receipt = await directory.route(
    id,
    'GET',
    `/commands/${operationId}`,
    new URLSearchParams({ threadId }),
    null,
    true,
    () => true,
  );
  assert.equal(receipt.result.turnId, 'turn-read-boundary');
  assert.equal(calls.length, 1);
});
