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
  const grantSecret = 'g'.repeat(43);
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
    const grantRequest = url.pathname === '/v1/phone/grants/grant-http/request';
    const expectedAuthorization = url.pathname === '/v1/phone/pairing/claim'
      ? undefined : grantRequest ? `Phone ${grantSecret}` : `Bearer ${token}`;
    if (request.headers.authorization !== expectedAuthorization) return json(response, 401, { error: 'unauthorized' });

    if (request.method === 'GET' && url.pathname === '/v1/phone/authorizations') {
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
      if (body?.code !== 'PAIR-HTTP' || Object.keys(body).length !== 1) {
        return json(response, 400, { error: 'bad pairing request' });
      }
      return json(response, 201, {
        version: 1,
        grant: {
          ownerId: identity.ownerId,
          clientId: identity.clientId,
          grantId: 'grant-http',
          name,
          expiresAt: Date.now() + 60_000,
          target,
          platform: 'web',
          state: 'active',
          revokedAt: null,
        },
        grantSecret,
      });
    }

    if (url.pathname === '/v1/phone/authorizations/grant-http' &&
        request.method === 'PATCH') {
      name = calls.at(-1).body.name;
      return json(response, 200, { ok: true });
    }

    if (url.pathname === '/v1/phone/authorizations/grant-http' &&
        request.method === 'DELETE') {
      assert.equal(calls.at(-1).body, null);
      revoked = true;
      return json(response, 200, { ok: true });
    }

    if (url.pathname === '/v1/phone/grants/grant-http/request' && request.method === 'GET') {
      assert.equal(calls.at(-1).body, null);
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        hostId: target.hostId,
        threadId: 'thread-http',
        clientMessageId: 'operation-http',
        clientOperationId: 'operation-http',
      });
      return json(response, 200, {
        version: 1,
        hostId: target.hostId,
        grantId: 'grant-http',
        clientOperationId: 'operation-http',
        clientMessageId: 'operation-http',
        threadId: 'thread-http',
        state: 'accepted',
        replyInspection: {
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

    if (url.pathname === '/v1/phone/grants/grant-http/request' && request.method === 'POST') {
      const envelope = calls.at(-1).body;
      assert.deepEqual(Object.fromEntries(url.searchParams), {});
      assert.equal(envelope.path, '/v1/replies');
      assert.deepEqual(envelope.target, target);
      if (envelope.query.clientMessageId === 'operation-unknown-http') {
        return json(response, 202, {
          version: 1,
          hostId: target.hostId,
          grantId: 'grant-http',
          ...envelope.query,
          state: 'unknown',
          receipt: null,
          error: 'PHONE_RESULT_UNKNOWN',
          retry: false,
        });
      }
      assert.deepEqual(envelope.query, {
        hostId: target.hostId,
        threadId: 'thread-http',
        clientMessageId: 'operation-send-http',
        clientOperationId: 'operation-send-http',
      });
      assert.deepEqual(envelope.body, {
        threadId: 'thread-http',
        clientMessageId: 'operation-send-http',
        text: '继续',
        attachmentIds: [],
        mode: 'next-turn',
      });
      assert.equal(Object.hasOwn(envelope.body, 'hostId'), false);
      assert.equal(Object.hasOwn(envelope.body, 'target'), false);
      return json(response, 200, {
        version: 1,
        hostId: target.hostId,
        grantId: 'grant-http',
        clientOperationId: 'operation-send-http',
        clientMessageId: 'operation-send-http',
        threadId: 'thread-http',
        state: 'accepted',
        replyInspection: {
          version: 2,
          hostId: target.hostId,
          threadId: 'thread-http',
          clientMessageId: 'operation-send-http',
          status: 'accepted',
          target,
          observedAt: new Date().toISOString(), evidence: null, capturedTarget: target,
          fingerprintVersion: null, fingerprint: null, receipt: null,
        },
        error: null,
        retry: false,
        receipt: {
          hostId: target.hostId,
          threadId: 'thread-http',
          clientMessageId: 'operation-send-http',
          state: 'accepted',
          turnId: 'turn-send-http',
          error: null,
        },
      });
    }

    return json(response, 404, { error: 'not found' });
  });
  const origin = await listenForFetch(server);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const bridge = createMyHostBridge({ baseUrl: origin, token });
  const paired = await bridge.pair(identity, { code: 'PAIR-HTTP', name: '手机浏览器', platform: 'web' });
  assert.equal(paired.name, '手机浏览器');
  const status = await paired.request(
    `/v1/replies/status?hostId=host-http&target=${encodeURIComponent(JSON.stringify(target))}` +
      '&threadId=thread-http&clientMessageId=operation-http&clientOperationId=operation-http',
    null,
  );
  assert.equal(status.receipt.turnId, 'turn-http');
  const sent = await paired.request(
    `/v1/replies?hostId=host-http&target=${encodeURIComponent(JSON.stringify(target))}`,
    {
      hostId: target.hostId,
      target,
      threadId: 'thread-http',
      clientMessageId: 'operation-send-http',
      text: '继续',
      attachmentIds: [],
      mode: 'next-turn',
    },
  );
  assert.equal(sent.turnId, 'turn-send-http');
  const beforeUnknown = calls.length;
  await assert.rejects(
    paired.request(
      `/v1/replies?hostId=host-http&target=${encodeURIComponent(JSON.stringify(target))}`,
      {
        hostId: target.hostId,
        target,
        threadId: 'thread-http',
        clientMessageId: 'operation-unknown-http',
        text: '继续确认',
        attachmentIds: [],
        mode: 'next-turn',
      },
    ),
    /没有确认原回复回执/,
  );
  assert.equal(calls.length, beforeUnknown + 1);
  assert.equal(calls.at(-1).body.query.clientOperationId, 'operation-unknown-http');

  await bridge.rename(identity, paired.grantId, '手机浏览器改名');
  await bridge.revoke(identity, paired.grantId);
  assert.equal((await bridge.authorized(identity)).length, 0);

  assert.ok(calls.length >= 5);
  assert.ok(calls.some(call => call.authorization === `Phone ${grantSecret}`));
  assert.deepEqual(calls.filter(call => call.path === '/v1/phone/grants/grant-http/request')
    .map(call => call.method), ['GET', 'POST', 'POST']);
  assert.ok(calls.filter(call => call.path.startsWith('/v1/phone/grants/grant-http/request'))
    .every(call => call.authorization === `Phone ${grantSecret}`));
  assert.equal(calls.some(call => call.body?.bridgeToken), false);
  assert.equal(calls.some(call => call.body?.hostToken), false);
});
