import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { listenForFetch } from './helpers/http.mjs';
import { createMyHostBridge } from '../src/my-host-bridge.mjs';

const identity = { ownerId: 'owner-http', clientId: 'client-http' };
const target = {
  agentId: 'codex',
  hostId: 'host-http',
  workspaceId: 'workspace-http',
  runtimeId: 'desktop-runtime',
};
const token = 'server-bridge-token-http';

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
}

test('My Host bridge works against a real HTTP server and keeps the token server-side', async t => {
  const calls = [];
  let name = '电脑 HTTP';
  let revoked = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/healthz') return json(response, 200, { ok: true });
    calls.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      authorization: request.headers.authorization,
      body: await bodyOf(request),
    });
    if (request.headers.authorization !== `Bearer ${token}`) return json(response, 401, { error: 'unauthorized' });

    if (request.method === 'GET' && url.pathname === '/v1/phone/authorizations') {
      if (url.searchParams.get('ownerId') !== identity.ownerId ||
          url.searchParams.get('clientId') !== identity.clientId) {
        return json(response, 403, { error: 'identity mismatch' });
      }
      return json(response, 200, {
        version: 1,
        bindings: revoked ? [] : [{
          ownerId: identity.ownerId,
          clientId: identity.clientId,
          grantId: 'grant-http',
          name,
          authorized: true,
          expiresAt: Date.now() + 60_000,
          online: true,
          canControl: true,
          target,
          capabilities: ['reply', 'events'],
        }],
      });
    }

    if (request.method === 'POST' && url.pathname === '/v1/phone/pairing/claim') {
      const body = calls.at(-1).body;
      if (body?.code !== 'PAIR-HTTP' || body?.platform !== 'web') {
        return json(response, 400, { error: 'bad pairing request' });
      }
      name = body.name;
      return json(response, 200, {
        binding: {
          ownerId: identity.ownerId,
          clientId: identity.clientId,
          grantId: 'grant-http',
          name,
          authorized: true,
          expiresAt: Date.now() + 60_000,
          online: true,
          canControl: true,
          target,
          capabilities: ['reply', 'events'],
        },
      });
    }

    if (url.pathname === '/v1/phone/authorizations/grant-http' &&
        request.method === 'PATCH') {
      name = calls.at(-1).body.name;
      return json(response, 200, { ok: true });
    }

    if (url.pathname === '/v1/phone/authorizations/grant-http' &&
        request.method === 'DELETE') {
      revoked = true;
      return json(response, 200, { ok: true });
    }

    if (url.pathname === '/v1/phone/grants/grant-http/request' && request.method === 'POST') {
      const body = calls.at(-1).body;
      assert.equal(body.path, '/v1/replies/status');
      assert.deepEqual(body.target, target);
      assert.deepEqual(body.query, {
        hostId: target.hostId,
        threadId: 'thread-http',
        id: 'operation-http',
      });
      return json(response, 200, {
        result: {
          version: 2,
          hostId: target.hostId,
          threadId: 'thread-http',
          clientMessageId: 'operation-http',
          status: 'accepted',
          target,
          observedAt: new Date().toISOString(),
          evidence: null,
          capturedTarget: target,
          fingerprintVersion: null,
          fingerprint: null,
          receipt: {
            hostId: target.hostId,
            threadId: 'thread-http',
            clientMessageId: 'operation-http',
            state: 'accepted',
            turnId: 'turn-http',
            error: null,
          },
        },
      });
    }

    return json(response, 404, { error: 'not found' });
  });
  const origin = await listenForFetch(server);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const bridge = createMyHostBridge({ baseUrl: origin, token });
  const bindings = await bridge.authorized(identity);
  assert.equal(bindings.length, 1);
  const status = await bindings[0].request(
    '/v1/replies/status?hostId=host-http&threadId=thread-http&id=operation-http',
    null,
  );
  assert.equal(status.receipt.turnId, 'turn-http');

  const paired = await bridge.pair(identity, {
    code: 'PAIR-HTTP',
    name: '手机浏览器',
    platform: 'web',
  });
  assert.equal(paired.name, '手机浏览器');
  await bridge.rename(identity, paired.grantId, '手机浏览器改名');
  await bridge.revoke(identity, paired.grantId);
  assert.equal((await bridge.authorized(identity)).length, 0);

  assert.ok(calls.length >= 5);
  assert.ok(calls.every(call => call.authorization === `Bearer ${token}`));
  assert.equal(calls.some(call => call.body?.bridgeToken), false);
  assert.equal(calls.some(call => call.body?.hostToken), false);
});
