import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMyHostBridge } from '../src/my-host-bridge.mjs';

const identity = { ownerId: 'account', clientId: 'browser' };
const target = { agentId: 'codex', hostId: randomUUID(), workspaceId: randomUUID(), runtimeId: 'desktop-runtime' };
const grant = { grantId: randomUUID(), ownerId: 'computer-owner', clientId: 'computer-client',
  target, name: '电脑', platform: 'web', state: 'active', revokedAt: null, expiresAt: new Date(Date.now() + 60000).toISOString() };
const claim = { version: 1, grant, grantSecret: 'g'.repeat(43) };
const token = 'server-bridge-token-shared';

test('a saved grant cannot follow a changed owner, client, account, runtime or workspace', async () => {
  let row = { ...grant, authorized: true, capabilities: ['reply'] };
  delete row.platform; // Real Host list rows omit this claim-only field.
  let sealed;
  const provider = () => createMyHostBridge({ token,
    secretStore: { get: () => sealed, set: (_, value) => { sealed = value; } },
    exchange: async ({ path, method }) => {
      if (method === 'PATCH') throw new Error('rename failed');
      return path.endsWith('/claim') ? claim : { version: 1, bindings: [row] };
    },
  });
  const paired = await provider().pair(identity, { code: 'PAIR', name: '另一名称' });
  assert.equal(paired.renamePending, true);
  assert.equal((await provider().authorized(identity)).length, 1);
  assert.deepEqual(await provider().authorized({ ...identity, ownerId: 'different' }), []);
  assert.deepEqual(await provider().authorized({ ...identity, clientId: 'different' }), []);
  const original = row;
  for (const change of [{ ownerId: 'other' }, { clientId: 'other' }, { platform: 'android' },
    { target: { ...target, runtimeId: 'other' } }, { target: { ...target, workspaceId: 'other' } }]) {
    row = { ...original, ...change };
    assert.deepEqual(await provider().authorized(identity), []);
  }
});

test('web claim never persists an inactive, incomplete, foreign-platform or unversioned grant', async () => {
  for (const result of [
    { ...claim, version: 2 }, { ...claim, grantSecret: '' },
    ...[{ platform: 'android' }, { platform: undefined }, { ownerId: '' }, { clientId: '' },
      { state: 'revoked', authorized: true }, { revokedAt: new Date().toISOString() },
      { expiresAt: new Date(0).toISOString() }, { target: { ...target, workspaceId: '' } },
    ].map(change => ({ ...claim, grant: { ...grant, ...change } })),
  ]) {
    let writes = 0;
    const bridge = createMyHostBridge({ token, exchange: async () => result, secretStore: { set() { writes++; } } });
    await assert.rejects(bridge.pair(identity, { code: 'PAIR' }), { status: 502 });
    assert.equal(writes, 0);
  }
});

test('pending HTTP results and contradictory inspections do not confirm a pairing or send', async () => {
  const calls = [];
  let result = claim, status = 202, writes = 0;
  const bridge = createMyHostBridge({ token, baseUrl: 'https://bridge.example',
    secretStore: { set() { writes++; } },
    fetchImpl: async (url, options) => {
      calls.push(options.method);
      return Response.json(result, { status });
    },
  });
  await assert.rejects(bridge.pair(identity, { code: 'PENDING' }), /未确认本次配对/);
  assert.equal(writes, 0);
  status = 201;
  const binding = await bridge.pair(identity, { code: 'NEW' });
  assert.equal(writes, 1);
  const threadId = randomUUID();
  const query = new URLSearchParams({ hostId: target.hostId, target: JSON.stringify(target) });
  for (const [http, inspectionStatus, otherTurn] of [
    [202, 'accepted', false], [200, 'confirming', false], [200, 'accepted', true],
  ]) {
    const id = randomUUID();
    const ids = { hostId: target.hostId, threadId, clientMessageId: id };
    const receipt = { ...ids, state: 'accepted', turnId: randomUUID(), error: null };
    status = http;
    result = { ...ids, version: 1, grantId: grant.grantId, clientOperationId: id,
      state: 'accepted', error: null, retry: false, receipt,
      replyInspection: { ...ids, version: 2, status: inspectionStatus, target, capturedTarget: target,
        evidence: null, fingerprint: null, fingerprintVersion: null, observedAt: new Date().toISOString(),
        receipt: otherTurn ? { ...receipt, turnId: randomUUID() } : receipt } };
    await assert.rejects(binding.request(`/v1/replies?${query}`, { ...ids, target, text: '继续',
      mode: 'next-turn', attachmentIds: [] }), /没有确认原回复回执/);
  }
  assert.deepEqual(calls, ['POST', 'POST', 'POST', 'POST', 'POST']);
});

test('unknown POST permits only explicit GET recovery; wrong host, captured target or nested receipt cannot confirm it', async () => {
  const methods = [];
  const id = randomUUID();
  const ids = { hostId: target.hostId, threadId: randomUUID(), clientMessageId: id, clientOperationId: id };
  const envelope = { version: 1, grantId: grant.grantId, ...ids };
  const receipt = { hostId: ids.hostId, threadId: ids.threadId, clientMessageId: id,
    state: 'accepted', turnId: randomUUID(), error: null };
  const inspection = { version: 2, hostId: ids.hostId, threadId: ids.threadId, clientMessageId: id,
    status: 'accepted', target, capturedTarget: target, evidence: null,
    fingerprintVersion: null, fingerprint: null, observedAt: new Date().toISOString(), receipt };
  let response;
  const bridge = createMyHostBridge({ token, exchange: async call => {
    if (call.path === '/v1/phone/pairing/claim') return claim;
    methods.push(call.method);
    assert.equal(call.authorization, 'Phone ' + claim.grantSecret);
    if (call.method === 'POST') {
      assert.deepEqual(call.body.query, ids);
      return { ...envelope, state: 'unknown', retry: false, error: 'PHONE_RESULT_UNKNOWN', receipt: null };
    }
    assert.equal(call.body, undefined);
    assert.deepEqual(Object.fromEntries(new URL(call.path, 'https://example.invalid').searchParams), ids);
    return response;
  } });
  const binding = await bridge.pair(identity, { code: 'PAIR' });
  const query = new URLSearchParams({ hostId: target.hostId, target: JSON.stringify(target) });
  await assert.rejects(binding.request(`/v1/replies?${query}`, { ...ids, target,
    text: '继续', mode: 'next-turn', attachmentIds: [] }), /没有确认/);
  const lookup = () => binding.request(`/v1/replies/status?${new URLSearchParams({ ...ids, target: JSON.stringify(target) })}`);
  for (const change of [{ hostId: 'foreign' },
    { replyInspection: { ...inspection, capturedTarget: { ...target, workspaceId: 'other' } } },
    { replyInspection: { ...inspection, receipt: { ...receipt, threadId: 'other' } } },
    { replyInspection: { ...inspection, evidence: undefined } },
  ]) {
    response = { ...envelope, state: 'unknown', replyInspection: inspection, ...change };
    await assert.rejects(lookup(), { status: 502 });
  }
  response = { ...envelope, state: 'unknown', replyInspection: inspection };
  assert.equal((await lookup()).receipt.turnId, receipt.turnId);
  assert.deepEqual(methods, ['POST', 'GET', 'GET', 'GET', 'GET', 'GET']);
});
