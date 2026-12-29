import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMyHostBridge } from '../src/my-host-bridge.mjs';

const identity = { ownerId: 'web-account', clientId: 'web-browser' };
const target = {
  agentId: 'codex',
  hostId: 'host-exchange',
  workspaceId: 'workspace-exchange',
  runtimeId: 'desktop-runtime',
};
const bridgeToken = 'server-bridge-token-exchange';
const grantSecret = 'g'.repeat(43);

function exchangeFixture(calls) {
  return async call => {
    calls.push(call);
    if (call.path === '/v1/phone/pairing/claim') {
      assert.equal(call.method, 'POST');
      assert.equal(call.authorization, undefined);
      assert.deepEqual(call.body, { code: 'PAIR-EXCHANGE' });
      return {
        version: 1,
        grant: {
          ownerId: 'host-bearer-owner',
          clientId: 'host-bearer-client',
          grantId: 'grant-exchange',
          name: '交换通道电脑',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          target,
          platform: 'web',
          state: 'active',
          revokedAt: null,
        },
        grantSecret,
      };
    }
    if (call.path === '/v1/phone/authorizations') {
      assert.equal(call.method, 'GET');
      assert.equal(call.authorization, `Bearer ${bridgeToken}`);
      return {
        version: 1,
        bindings: [{
          ownerId: 'host-bearer-owner',
          clientId: 'host-bearer-client',
          grantId: 'grant-exchange',
          name: '交换通道电脑',
          authorized: true,
          expiresAt: Date.now() + 60_000,
          online: true,
          canControl: true,
          target,
          capabilities: ['reply'],
        }],
      };
    }
    if (call.path.startsWith('/v1/phone/grants/grant-exchange/request')) {
      assert.equal(call.authorization, `Phone ${grantSecret}`);
      const ids = {
        hostId: target.hostId,
        threadId: 'thread-exchange',
        clientMessageId: 'operation-exchange',
        clientOperationId: 'operation-exchange',
      };
      if (call.method === 'GET') {
        assert.equal(call.body, undefined);
        assert.deepEqual(
          Object.fromEntries(new URL(call.path, 'https://phone.invalid').searchParams),
          ids,
        );
        return {
          version: 1,
          hostId: target.hostId,
          grantId: 'grant-exchange',
          clientOperationId: 'operation-exchange',
          clientMessageId: 'operation-exchange',
          threadId: 'thread-exchange',
          state: 'accepted',
          replyInspection: {
            version: 2,
            hostId: target.hostId,
            threadId: 'thread-exchange',
            clientMessageId: 'operation-exchange',
            status: 'accepted',
            target,
            observedAt: new Date().toISOString(),
            evidence: null,
            capturedTarget: target,
            fingerprintVersion: null,
            fingerprint: null,
            receipt: {
              hostId: target.hostId,
              threadId: 'thread-exchange',
              clientMessageId: 'operation-exchange',
              state: 'accepted',
              turnId: 'turn-exchange',
              error: null,
            },
          },
        };
      }
      assert.equal(call.method, 'POST');
      assert.deepEqual(call.body.query, {
        hostId: target.hostId,
        threadId: 'thread-exchange',
        clientMessageId: 'operation-send-exchange',
        clientOperationId: 'operation-send-exchange',
      });
      assert.equal(call.body.path, '/v1/replies');
      assert.deepEqual(call.body.target, target);
      assert.deepEqual(call.body.body, {
        threadId: 'thread-exchange',
        clientMessageId: 'operation-send-exchange',
        text: '继续',
        attachmentIds: [],
        mode: 'next-turn',
      });
      return {
        version: 1,
        hostId: target.hostId,
        grantId: 'grant-exchange',
        clientOperationId: 'operation-send-exchange',
        clientMessageId: 'operation-send-exchange',
        threadId: 'thread-exchange',
        state: 'accepted',
        replyInspection: {
          version: 2,
          hostId: target.hostId,
          threadId: 'thread-exchange',
          clientMessageId: 'operation-send-exchange',
          status: 'accepted',
          target,
          observedAt: new Date().toISOString(), evidence: null, capturedTarget: target,
          fingerprintVersion: null, fingerprint: null, receipt: null,
        },
        error: null,
        retry: false,
        receipt: {
          hostId: target.hostId,
          threadId: 'thread-exchange',
          clientMessageId: 'operation-send-exchange',
          state: 'accepted',
          turnId: 'turn-send-exchange',
          error: null,
        },
      };
    }
    throw new Error(`unexpected exchange path ${call.path}`);
  };
}

test('My Host bridge uses the server-side exchange channel without exposing bearer or grant secrets', async () => {
  const calls = [];
  const secrets = new Map();
  const secretStore = {
    get: key => secrets.get([key.ownerId, key.clientId, key.grantId].join(':')),
    set: (key, value) => secrets.set([key.ownerId, key.clientId, key.grantId].join(':'), value),
    delete: key => secrets.delete([key.ownerId, key.clientId, key.grantId].join(':')),
  };
  let fetchCalled = false;
  const bridge = createMyHostBridge({
    token: bridgeToken,
    secretStore,
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error('exchange mode must not call fetch');
    },
    exchange: exchangeFixture(calls),
  });

  const paired = await bridge.pair(identity, { code: 'PAIR-EXCHANGE', platform: 'web' });
  const restored = (await bridge.authorized(identity))[0];
  const status = await restored.request(
    `/v1/replies/status?hostId=host-exchange&target=${encodeURIComponent(JSON.stringify(target))}` +
      '&threadId=thread-exchange&clientMessageId=operation-exchange&clientOperationId=operation-exchange',
    null,
  );

  assert.equal(status.receipt.turnId, 'turn-exchange');
  const sent = await restored.request(
    `/v1/replies?hostId=host-exchange&target=${encodeURIComponent(JSON.stringify(target))}`,
    {
      hostId: target.hostId,
      target,
      threadId: 'thread-exchange',
      clientMessageId: 'operation-send-exchange',
      text: '继续',
      attachmentIds: [],
      mode: 'next-turn',
    },
  );
  assert.equal(sent.turnId, 'turn-send-exchange');
  assert.equal(fetchCalled, false);
  assert.equal(JSON.stringify(paired).includes(bridgeToken), false);
  assert.equal(JSON.stringify(paired).includes(grantSecret), false);
  assert.deepEqual(calls.map(call => call.path.split('?')[0]), [
    '/v1/phone/pairing/claim',
    '/v1/phone/authorizations',
    '/v1/phone/grants/grant-exchange/request',
    '/v1/phone/grants/grant-exchange/request',
  ]);

  const restartedCalls = [];
  const restarted = createMyHostBridge({
    token: bridgeToken,
    secretStore,
    exchange: exchangeFixture(restartedCalls),
  });
  const restartedBinding = (await restarted.authorized(identity))[0];
  assert.equal(
    (await restartedBinding.request(
      `/v1/replies/status?hostId=host-exchange&target=${encodeURIComponent(JSON.stringify(target))}` +
        '&threadId=thread-exchange&clientMessageId=operation-exchange&clientOperationId=operation-exchange',
      null,
    )).receipt.turnId,
    'turn-exchange',
  );
  assert.deepEqual(restartedCalls.map(call => call.authorization), [
    `Bearer ${bridgeToken}`,
    `Phone ${grantSecret}`,
  ]);
});

test('My Host web grant rejects a foreign target and a mismatched receipt identity', async () => {
  const calls = [];
  const bridge = createMyHostBridge({
    token: bridgeToken,
    exchange: async call => {
      calls.push(call);
      if (call.path === '/v1/phone/pairing/claim') {
        return {
          version: 1,
          grant: {
            ownerId: 'host-owner',
            clientId: 'host-client',
            grantId: 'grant-guard',
            name: '边界测试电脑',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            target,
            platform: 'web',
            state: 'active',
            revokedAt: null,
          },
          grantSecret,
        };
      }
      return {
        version: 1,
        hostId: target.hostId,
        grantId: 'grant-guard',
        clientOperationId: 'foreign-operation',
        clientMessageId: 'foreign-operation',
        threadId: 'thread-guard',
        state: 'accepted',
        replyInspection: {},
      };
    },
  });
  const paired = await bridge.pair(identity, { code: 'PAIR-GUARD' });
  const beforeForeignTarget = calls.length;
  await assert.rejects(
    paired.request(
      `/v1/replies/status?hostId=${target.hostId}&target=${encodeURIComponent(JSON.stringify({
        ...target,
        workspaceId: 'foreign-workspace',
      }))}&threadId=thread-guard&clientMessageId=operation-guard&clientOperationId=operation-guard`,
      null,
    ),
    /运行目标与当前授权不一致/,
  );
  assert.equal(calls.length, beforeForeignTarget);

  await assert.rejects(
    paired.request(
      `/v1/replies/status?hostId=${target.hostId}&target=${encodeURIComponent(JSON.stringify(target))}` +
        '&threadId=thread-guard&clientMessageId=operation-guard&clientOperationId=operation-guard',
      null,
    ),
    /操作身份与原请求不匹配/,
  );
});
