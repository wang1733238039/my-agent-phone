// Uses the actual local Host handler with synthetic state and a recording runtime.
// --android also exposes only the Phone routes to a dedicated loopback emulator.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { createApp } from '../src/server.mjs';
import { hashPassword } from '../src/config.mjs';
import { createMyHostBridge } from '../src/my-host-bridge.mjs';
import { androidLoopback } from './my-host-android-loopback.mjs';

const root = process.argv[2];
assert.ok(root, 'Supply a My Host checkout');
const android = process.argv.includes('--android');
const source = resolve(root, 'apps/host-agent/src/phone-grants.ts');
const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const hostSha256 = await digest(source);
const { PhoneGrantStore, handlePhoneGrantPreAuthRoute } = await import(
  pathToFileURL(source).href
);
const target = { agentId: 'codex', hostId: randomUUID(), workspaceId: randomUUID(), runtimeId: 'desktop-runtime' };
const threadId = randomUUID();
const hostToken = randomBytes(32).toString('base64url');
const directory = await mkdtemp(join(tmpdir(), 'phone-grant-check-'));
const user = { username: 'admin', password: randomUUID() };
const configuration = { database: join(directory, 'web.sqlite'), controlsEnabled: true,
  username: user.username, passwordHash: hashPassword(user.password), agentToken: randomUUID(),
  myHostBridge: { token: hostToken, exchange } };
let app, origin;
async function start() {
  app = createApp(configuration);
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + app.server.address().port;
}

async function login() {
  const response = await fetch(origin + '/api/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(user) });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const { csrf } = await response.json();
  return async (path, body, expected = 200) => {
    const result = await fetch(origin + '/api/' + path, {
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    assert.equal(result.status, expected);
    return result.json();
  };
}
const calls = [];
const receipts = new Map();
let submits = 0;
let store;

function handle(request, response, url) {
  calls.push({ method: request.method, path: url.pathname });
  return handlePhoneGrantPreAuthRoute({
    request, response, url, currentTarget: target, store, hostToken,
    submit: async input => {
      submits++;
      const { clientMessageId } = input;
      assert.equal(input.threadId, threadId);
      assert.ok(!receipts.has(clientMessageId));
      const receipt = { hostId: target.hostId, threadId, clientMessageId, state: 'accepted',
        turnId: randomUUID(), error: null, attachmentIds: [] };
      receipts.set(clientMessageId, receipt);
      // The runtime accepted the message, but its response was lost. The Host
      // must record unknown and the client must use GET after restarting.
      if (submits === 1) throw new Error('synthetic downstream disconnect');
      return receipt;
    },
    deliveryStatus: (thread, clientMessageId) => ({
      version: 2, hostId: target.hostId, threadId: thread, clientMessageId,
      target, observedAt: new Date().toISOString(), capturedTarget: target, evidence: null,
      fingerprintVersion: null, fingerprint: null, status: 'accepted', receipt: receipts.get(clientMessageId),
    }),
  });
}

async function exchange({ method, path, body, authorization }) {
  const url = new URL(path, 'https://test.invalid');
  const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  request.method = method;
  request.headers = authorization ? { authorization } : {};
  let status, value;
  const response = {
    writeHead(code) { status = code; return this; },
    end(data) { value = JSON.parse(data); },
  };
  assert.ok(await handle(request, response, url));
  if (status >= 400) throw Object.assign(new Error(value.error), { status });
  return value;
}

function admin(method, path, body) {
  return exchange({ method, path: '/v1/phone/' + path, body, authorization: `Bearer ${hostToken}` });
}

async function offer(platform) {
  const { code } = await admin('POST', 'pairing/offers', { target, platform, name: '电脑' });
  const claim = () => exchange({ method: 'POST', path: '/v1/phone/pairing/claim', body: { code } });
  await assert.rejects(claim, /PHONE_PAIRING_REQUIRES_HOST_CONFIRMATION/);
  await admin('POST', 'pairing/confirm', { code, target });
  return code;
}

try {
  store = new PhoneGrantStore(directory);
  await start();
  const browser = await login(), other = await login();
  assert.deepEqual((await browser('devices')).devices, []);
  const code = await offer('web');
  const paired = await browser('device-pairings/claim', { code, name: '网页电脑' }, 201);
  const base = `devices/${paired.device.id}`;
  assert.equal(paired.device.name, '网页电脑');
  assert.match((await other('device-pairings/claim', { code }, 409)).error, /已使用/);
  assert.ok(!JSON.stringify(paired).includes('grantSecret') && !JSON.stringify(paired).includes(hostToken));
  assert.deepEqual((await other('devices')).devices, []);
  await other(base + '/revoke', {}, 403);
  await browser(base + '/threads', undefined, 409);
  // Phone grants do not yet expose workspace reads. Exercise the real bridge
  // for this one send, without inventing a thread in the browser directory.
  const identity = app.store.db.prepare('SELECT owner_id AS ownerId, client_id AS clientId FROM my_host_grant_secrets').get();
  const provider = createMyHostBridge({ ...configuration.myHostBridge, secretStore: {
    get: key => app.store.getMyHostGrantSecret(key.ownerId, key.clientId, key.grantId),
  } });
  const [web] = await provider.authorized(identity);
  const clientMessageId = randomUUID();
  const intent = { hostId: target.hostId, target, threadId, clientMessageId, text: '继续', mode: 'next-turn', attachmentIds: [] };
  const params = new URLSearchParams({ hostId: target.hostId, target: JSON.stringify(target) });
  await assert.rejects(web.request(`/v1/replies?${params}`, intent), /没有确认原回复回执/);
  await app.close();
  store = new PhoneGrantStore(directory);
  await start();
  assert.equal((await browser('devices')).devices[0].id, paired.device.id);
  const receiptUrl = `${base}/commands/${clientMessageId}?threadId=${threadId}`;
  await other(receiptUrl, undefined, 403);
  const before = calls.length;
  const result = await browser(receiptUrl);
  assert.equal(result.state, 'accepted');
  assert.equal(result.result.turnId, receipts.get(clientMessageId).turnId);
  assert.deepEqual(calls.slice(before).map(c => c.method), ['GET', 'GET']);
  assert.equal(submits, 1);
  const revokeWeb = async () => {
    await browser(base + '/revoke', {});
    assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM my_host_grant_secrets').get().n, 0);
    await browser(receiptUrl, undefined, 403);
    await browser('logout', {});
    await browser('devices', undefined, 401);
    const query = new URLSearchParams({ threadId, clientMessageId, clientOperationId: clientMessageId });
    await assert.rejects(web.request(`/v1/replies/status?${params}&${query}`), { code: 'PHONE_GRANT_REVOKED' });
  };
  let installed;
  if (android) {
    const lookup = await androidLoopback({ directory, target, threadId, code: await offer('android'), handle,
      beforeLookup: async () => {
        assert.equal((await browser('devices')).devices.length, 1);
        await revokeWeb();
      } });
    const { bindings } = await admin('GET', 'authorizations');
    installed = lookup.installed;
    assert.equal(bindings.length, 2);
    assert.equal(bindings[0].ownerId, bindings[1].ownerId);
    assert.notEqual(bindings[0].clientId, bindings[1].clientId);
    const mobile = bindings.find(b => b.grantId !== web.grantId);
    assert.equal(lookup.path, `/v1/phone/grants/${mobile.grantId}/request`);
    const id = lookup.query.clientMessageId;
    assert.notEqual(id, clientMessageId);
    assert.ok(receipts.has(id));
    assert.deepEqual(lookup.query, { hostId: target.hostId, threadId, clientMessageId: id, clientOperationId: id });
  } else await revokeWeb();
  const active = (await admin('GET', 'authorizations')).bindings.filter(b => b.authorized);
  assert.equal(active.length, android ? 1 : 0);
  assert.equal(submits, android ? 2 : 1);
  assert.equal(hostSha256, await digest(source));
  const report = { status: 'passed', scope: 'Host source handler + synthetic runtime', hostSha256,
    web: 'two HTTP logins, pair, rename, isolated session, downstream disconnect, SQLite reopen, GET, revoke, logout',
    android: android ? 'emulator loopback claim, restore, POST, GET after web revoke, reused code refused' : null,
    installed, submits };
  const folder = '.local/mobile-acceptance/phone-grant';
  await mkdir(folder, { recursive: true });
  const file = `${folder}/${Date.now()}.json`;
  await writeFile(file, JSON.stringify(report, null, 2) + '\n');
  console.log('PASS', report, file);
} finally {
  await app?.close();
  await rm(directory, { recursive: true, force: true });
}
