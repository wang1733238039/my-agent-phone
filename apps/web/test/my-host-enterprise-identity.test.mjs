import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import {
  assertEnterpriseGrantNotPhone,
  createEnterpriseKeyPair,
  createEnterpriseSigner,
  createMyHostEnterpriseIdentity,
  requestMessage,
} from '../src/my-host-enterprise-identity.mjs';

function response(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return value; },
  };
}

test('enterprise identity signs enrollment and authenticated requests with the Host canonical message', async () => {
  const identity = createEnterpriseKeyPair();
  const transport = createEnterpriseKeyPair();
  const signer = createEnterpriseSigner({
    privateKey: identity.privateKey,
    transportPrivateKey: transport.privateKey,
  });
  const calls = [];
  const client = createMyHostEnterpriseIdentity({
    baseUrl: 'https://host.example',
    signer,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/v1/auth/trial'))
        return response({
          token: 'session-token',
          expiresAt: '2026-12-30T00:00:00.000Z',
          userId: 'user-1',
          deviceId: 'device-1',
        });
      return response({ userId: 'user-1', deviceId: 'device-1' });
    },
  });

  const session = await client.loginTrial('trial-user', 'trial-password', 'Phone');
  assert.equal(session.userId, 'user-1');
  const login = calls[0];
  const enrollment = JSON.parse(login.options.body);
  assert.match(enrollment.publicKey, /^-----BEGIN PUBLIC KEY-----/);
  assert.match(enrollment.transportId, /^[a-f0-9]{64}$/);
  assert.equal(enrollment.proof.length, 86);
  assert.equal(enrollment.transportProof.length, 86);

  const me = await client.me();
  assert.equal(me.userId, 'user-1');
  const call = calls[1];
  assert.equal(call.options.headers.Authorization, 'Bearer session-token');
  const message = requestMessage({
    token: 'session-token',
    method: 'POST',
    path: '/v1/identity/me',
    bodyBytes: '{}',
    time: call.options.headers['x-myhost-time'],
    nonce: call.options.headers['x-myhost-nonce'],
  });
  assert.equal(
    verify(
      null,
      message,
      createPublicKey(identity.publicKey),
      Buffer.from(call.options.headers['x-myhost-signature'], 'base64url'),
    ),
    true,
  );
});

test('enterprise grant is normalized but cannot be projected into Phone authorization', async () => {
  const identity = createEnterpriseKeyPair();
  const transport = createEnterpriseKeyPair();
  const signer = createEnterpriseSigner({
    privateKey: identity.privateKey,
    transportPrivateKey: transport.privateKey,
  });
  const client = createMyHostEnterpriseIdentity({
    baseUrl: 'https://host.example',
    signer,
    fetchImpl: async (url) => {
      if (url.endsWith('/v1/auth/trial'))
        return response({
          token: 'session-token',
          expiresAt: '2026-12-30T00:00:00.000Z',
          userId: 'user-1',
          deviceId: 'device-1',
        });
      if (url.endsWith('/v1/identity/accept'))
        return response({
          grantId: 'grant-1',
          orgId: 'org-1',
          peerDeviceId: 'peer-1',
          projectId: 'project-1',
          threadId: 'thread-1',
        });
      return response({});
    },
  });
  await client.loginTrial('trial-user', 'trial-password', 'Phone');
  const grant = await client.accept('pair-code');
  assert.deepEqual(grant, {
    grantId: 'grant-1',
    orgId: 'org-1',
    peerDeviceId: 'peer-1',
    projectId: 'project-1',
    threadId: 'thread-1',
  });
  assert.throws(
    () => assertEnterpriseGrantNotPhone(grant),
    error => error.code === 'ENTERPRISE_GRANT_NOT_PHONE_AUTHORIZATION',
  );
});
