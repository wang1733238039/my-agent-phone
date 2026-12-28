import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';

const fail = message => {
  throw new Error(message);
};

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const base64Url = bytes => Buffer.from(bytes).toString('base64url');
const asPrivateKey = value =>
  value && typeof value === 'object' && value.type === 'private' ? value : createPrivateKey(value);

export function bindingMessage({ name, publicKey, transportId, subject }) {
  return Buffer.from(JSON.stringify([
    'myhost.enroll.v1',
    name,
    publicKey,
    transportId,
    subject ?? null,
  ]));
}

export function requestMessage({ token, method, path, bodyBytes = '', time, nonce }) {
  return Buffer.from(JSON.stringify([
    'myhost.request.v1',
    digest(token),
    String(method).toUpperCase(),
    path,
    digest(bodyBytes),
    time,
    nonce,
  ]));
}

export function createEnterpriseKeyPair() {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function transportId(privateKey) {
  const key = privateKey && typeof privateKey === 'object' && privateKey.type === 'private'
    ? privateKey
    : asPrivateKey(privateKey);
  const x = createPublicKey(key).export({ format: 'jwk' }).x;
  return Buffer.from(x, 'base64url').toString('hex');
}

export function createEnrollment({ name, privateKey, transportPrivateKey, subject }) {
  if (typeof name !== 'string' || !name || name.length > 80) fail('My Host 设备名称无效');
  const identityKey = asPrivateKey(privateKey);
  const transportKey = asPrivateKey(transportPrivateKey);
  const publicKey = createPublicKey(identityKey).export({ type: 'spki', format: 'pem' });
  const id = transportId(transportKey);
  if (
    createPublicKey(identityKey).export({ format: 'jwk' }).x ===
    createPublicKey(transportKey).export({ format: 'jwk' }).x
  ) fail('My Host 企业身份密钥和 transport 密钥必须不同');
  const message = bindingMessage({ name, publicKey, transportId: id, subject });
  return {
    name,
    publicKey,
    transportId: id,
    proof: base64Url(sign(null, message, identityKey)),
    transportProof: base64Url(sign(null, message, transportKey)),
    ...(subject === undefined ? {} : { subject }),
  };
}

function origin(value) {
  let url;
  try { url = new URL(String(value)); } catch { fail('My Host 企业服务地址无效'); }
  if (!['https:', 'http:'].includes(url.protocol) ||
      (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) ||
      url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname))
    fail('My Host 企业服务必须使用 HTTPS；本机开发才允许回环 HTTP');
  return url.origin;
}

function sessionShape(value) {
  if (!value || typeof value !== 'object' ||
      typeof value.token !== 'string' || !value.token ||
      typeof value.expiresAt !== 'string' || !value.expiresAt ||
      typeof value.userId !== 'string' || !value.userId ||
      typeof value.deviceId !== 'string' || !value.deviceId)
    fail('My Host 企业会话返回格式无效');
  return {
    token: value.token,
    expiresAt: value.expiresAt,
    userId: value.userId,
    deviceId: value.deviceId,
  };
}

export function assertEnterpriseGrantNotPhone(grant) {
  if (!grant || typeof grant !== 'object' ||
      typeof grant.grantId !== 'string' ||
      typeof grant.orgId !== 'string' ||
      typeof grant.peerDeviceId !== 'string' ||
      typeof grant.projectId !== 'string' ||
      typeof grant.threadId !== 'string' ||
      !grant.grantId || !grant.orgId || !grant.peerDeviceId || !grant.projectId || !grant.threadId)
    fail('My Host 企业 grant 格式无效');
  throw Object.assign(new Error('My Host 企业 grant 不能直接转换为 Phone RuntimeTarget 授权'), {
    code: 'ENTERPRISE_GRANT_NOT_PHONE_AUTHORIZATION',
  });
}

export function normalizeEnterpriseGrant(value) {
  if (!value || typeof value !== 'object' ||
      typeof value.grantId !== 'string' || typeof value.orgId !== 'string' ||
      typeof value.peerDeviceId !== 'string' || typeof value.projectId !== 'string' ||
      typeof value.threadId !== 'string' ||
      !value.grantId || !value.orgId || !value.peerDeviceId || !value.projectId || !value.threadId)
    fail('My Host 企业 grant 格式无效');
  return {
    grantId: value.grantId,
    orgId: value.orgId,
    peerDeviceId: value.peerDeviceId,
    projectId: value.projectId,
    threadId: value.threadId,
    ...(typeof value.taskId === 'string' && value.taskId ? { taskId: value.taskId } : {}),
  };
}

/**
 * Enterprise identity is a separate transport from the Phone bridge.
 * `sessionStore` must keep the session in the owning server-side account
 * boundary; this module never exposes it to browser JavaScript.
 */
export function createMyHostEnterpriseIdentity(config = {}) {
  const baseUrl = origin(config.baseUrl);
  const fetchImpl = config.fetchImpl || fetch;
  const signer = config.signer;
  if (!signer || typeof signer.sign !== 'function' || typeof signer.enrollment !== 'function')
    fail('缺少 My Host 企业客户端签名器');
  const sessionStore = config.sessionStore || {
    value: null,
    load() { return this.value; },
    save(value) { this.value = value; },
    clear() { this.value = null; },
  };

  async function call(path, { method = 'POST', body, signed = true } = {}) {
    const wire = body === undefined ? '' : JSON.stringify(body);
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (signed) {
      const session = sessionShape(sessionStore.load());
      const time = String(Date.now());
      const nonce = randomBytes(24).toString('base64url');
      Object.assign(headers, {
        Authorization: `Bearer ${session.token}`,
        'x-myhost-time': time,
        'x-myhost-nonce': nonce,
        'x-myhost-signature': signer.sign(requestMessage({
          token: session.token,
          method,
          path,
          bodyBytes: wire,
          time,
          nonce,
        })),
      });
    }
    const response = await fetchImpl(baseUrl + path, {
      method,
      redirect: 'error',
      headers,
      ...(body === undefined ? {} : { body: wire }),
    });
    let value = null;
    try { value = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(value?.error || 'My Host 企业请求失败');
      error.status = response.status;
      error.code = value?.error;
      throw error;
    }
    return value || {};
  }

  async function login(path, body) {
    const result = await call(path, { body, signed: false });
    const session = sessionShape(result);
    sessionStore.save(session);
    return session;
  }

  const enrollment = (name, subject) => signer.enrollment(name, subject);

  return {
    async loginTrial(username, password, name) {
      return login('/v1/auth/trial', { username, password, ...enrollment(name) });
    },
    async loginDevelopment(subject, name) {
      return login('/v1/auth/dev', enrollment(name, subject));
    },
    async exchange(pollToken, code) {
      return login('/v1/auth/exchange', { pollToken, code });
    },
    async me() { return call('/v1/identity/me', { body: {} }); },
    async createOrganization(name) { return call('/v1/identity/create', { body: { name } }); },
    async invite(orgId) { return call('/v1/identity/invite', { body: { orgId } }); },
    async join(code) { return call('/v1/identity/join', { body: { code } }); },
    async pair({ orgId, projectId, threadId, taskId }) {
      return call('/v1/identity/pair', {
        body: { orgId, projectId, threadId, ...(taskId === undefined ? {} : { taskId }) },
      });
    },
    async accept(code) {
      return normalizeEnterpriseGrant(await call('/v1/identity/accept', { body: { code } }));
    },
    async peers(orgId) { return call('/v1/identity/peers', { body: { orgId } }); },
    async unpair(orgId, grantId) { return call('/v1/identity/unpair', { body: { orgId, grantId } }); },
    async revokeDevice(orgId, deviceId) {
      return call('/v1/identity/revoke-device', { body: { orgId, deviceId } });
    },
    async revokeMember(orgId, userId) {
      return call('/v1/identity/revoke-member', { body: { orgId, userId } });
    },
    async logout() {
      const result = await call('/v1/identity/logout', { body: {} });
      sessionStore.clear();
      return result;
    },
  };
}

export function createEnterpriseSigner({ privateKey, transportPrivateKey }) {
  return {
    enrollment(name, subject) {
      return createEnrollment({ name, privateKey, transportPrivateKey, subject });
    },
    sign(message) {
      return base64Url(sign(null, message, asPrivateKey(privateKey)));
    },
  };
}
