import { checkWebGrant, checkReceipt, replyInspection, sameTarget, targetKeys } from './my-host-grant.mjs';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const allowedPaths = new Set([
  '/v1/workspace',
  '/v1/history',
  '/v1/threads/search-history',
  '/v1/threads/next-turn-suggestion',
  '/v1/events',
  '/v1/models',
  '/v1/usage',
  '/v1/replies',
  '/v1/replies/status',
  '/v1/receipts',
  '/v1/stop',
  '/v1/queue/execute',
  '/v1/queue/cancel',
  '/v1/approvals',
  '/v1/threads',
  '/v1/threads/read',
  '/v1/threads/actions',
  '/v1/threads/fork-options',
  '/v1/threads/fork',
  '/v1/workspace-management',
  '/v1/desktop/creation-status',
  '/v1/desktop/creations',
  '/v1/desktop/creation-attachments',
  '/v1/desktop/creations/submit',
  '/v1/desktop/creations/detach',
  '/v1/desktop/creation-receipts',
  '/v1/desktop/open',
  '/v1/desktop/open-status',
  '/v1/connection-routes',
  '/v1/voice/readiness',
  '/v1/voice/transcriptions',
  '/v1/voice/transcriptions/audio',
  '/v1/attachments',
  '/v1/attachments/resolve',
  '/v1/attachments/resolve-link',
  '/v1/file-transfers',
  '/v1/file-transfers/content',
]);

const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};

const phoneGrantRoute = grantId => `/v1/phone/grants/${encodeURIComponent(grantId)}/request`;
const operationId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;

// A 404 for a missing offer/grant is not a missing API. Never echo upstream
// diagnostics (which can include request data) back to the browser.
const phoneErrors = new Map([
  ['PHONE_PAIRING_NOT_FOUND', '配对码无效，请在电脑上重新获取'],
  ['PHONE_PAIRING_EXPIRED', '配对码已过期，请在电脑上重新获取'],
  ['PHONE_PAIRING_ALREADY_USED', '配对码已使用，请在电脑上重新获取'],
  ['PHONE_PAIRING_REQUIRES_HOST_CONFIRMATION', '请先在电脑上确认本次配对'],
  ['PHONE_PAIRING_CLIENT_MISMATCH', '配对码不属于当前设备，请重新配对'],
  ['PHONE_GRANT_NOT_FOUND', '找不到这台电脑的授权，请重新配对'],
  ['PHONE_GRANT_CREDENTIAL_INVALID', '此电脑的授权已失效，请重新配对'],
  ['PHONE_GRANT_EXPIRED', '此电脑的授权已过期，请重新配对'],
  ['PHONE_GRANT_REVOKED', '此电脑的授权已撤销，请重新配对'],
  ['PHONE_TARGET_CHANGED', '电脑运行目标已变化，请重新配对'],
  ['PHONE_OPERATION_ID_REUSED', '操作编号与原请求不符，请核对原消息'],
  ['PHONE_CLIENT_MESSAGE_ID_REUSED', '消息编号与原请求不符，请核对原消息'],
  ['PHONE_REQUEST_REJECTED', '电脑未接受这条回复，请核对当前会话状态'],
  ['PHONE_ROUTE_NOT_FOUND', 'My Host 尚不支持此手机授权操作'],
  ['PHONE_METHOD_NOT_ALLOWED', 'My Host 尚不支持此手机授权操作'],
  ['PHONE_PATH_UNSUPPORTED', 'My Host 尚不支持此手机授权操作'],
]);

const unsupportedPhoneContract = () => {
  const error = new Error('My Host 手机授权接口尚未上线');
  error.status = 503;
  error.code = 'MY_HOST_PHONE_UNAVAILABLE';
  throw error;
};

function baseUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { fail(500, 'My Host bridge 地址无效'); }
  if (!['https:', 'http:'].includes(url.protocol) ||
      (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) ||
      url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname))
    fail(500, 'My Host bridge 必须使用 HTTPS；本机开发才允许回环 HTTP');
  return url.origin;
}

function target(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(502, 'My Host 返回的电脑身份无效');
  for (const key of ['agentId', 'hostId', 'workspaceId', 'runtimeId'])
    if (typeof value[key] !== 'string' || !value[key] || value[key].length > 256)
      fail(502, 'My Host 返回的电脑身份不完整');
  return Object.fromEntries(Object.entries(value).filter(([key]) =>
    ['agentId', 'hostId', 'workspaceId', 'runtimeId', 'account'].includes(key)));
}

function bindingShape(value, identity) {
  const expiresAt = typeof value?.expiresAt === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value.expiresAt)
    ? Date.parse(value.expiresAt) : value?.expiresAt;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      value.ownerId !== identity.ownerId || value.clientId !== identity.clientId ||
      typeof value.grantId !== 'string' || !value.grantId ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
      value.authorized !== true || typeof value.name !== 'string' || !value.name.trim())
    return null;
  const result = {
    ownerId: value.ownerId,
    clientId: value.clientId,
    grantId: value.grantId,
    name: value.name.trim().slice(0, 80),
    authorized: true,
    expiresAt,
    online: value.online === true,
    canControl: value.canControl === true,
    target: target(value.target),
    capabilities: Array.isArray(value.capabilities)
      ? value.capabilities.filter(item => typeof item === 'string').slice(0, 64)
      : [],
  };
  return result;
}

function parseRequestPath(path) {
  let url;
  try { url = new URL(path, 'https://phone.invalid'); } catch { fail(400, 'My Host 请求地址无效'); }
  if (url.origin !== 'https://phone.invalid' || !allowedPaths.has(url.pathname))
    fail(400, 'My Host 不支持此操作');
  return { path: url.pathname, query: Object.fromEntries(url.searchParams) };
}

function validateResponse(response) {
  if (!response || typeof response !== 'object' || Array.isArray(response))
    fail(502, 'My Host 返回格式无效');
  return response;
}

function phoneOperation(response, binding, ids) {
  if (response.version !== 1 || response.hostId !== ids.hostId || response.grantId !== binding.grantId ||
      response.clientOperationId !== ids.clientOperationId ||
      response.clientMessageId !== ids.clientMessageId ||
      response.threadId !== ids.threadId)
    fail(502, 'My Host 返回的操作身份与原请求不匹配');
  return response;
}

/**
 * Creates the server-side provider used by the web app.
 *
 * The bridge token is server-only. Browsers receive neither this token nor the
 * Host device token. Every RPC is scoped by grantId and the full target.
 */
export function createMyHostBridge(config = {}) {
  const exchange = typeof config.exchange === 'function' ? config.exchange : null;
  if (!exchange && !config.baseUrl) fail(500, '缺少 My Host bridge 地址或出站通道');
  const origin = config.baseUrl ? baseUrl(config.baseUrl) : null;
  const bridgeToken = String(config.token || '');
  if (!/^[A-Za-z0-9._~-]{16,512}$/.test(bridgeToken))
    fail(500, '缺少 My Host bridge 服务凭据');
  const fetchImpl = config.fetchImpl || fetch;
  const memorySecrets = new Map();
  const secretStore = config.secretStore || {
    get: key => memorySecrets.get(secretKey(key)),
    set: (key, value) => memorySecrets.set(secretKey(key), value),
    delete: key => memorySecrets.delete(secretKey(key)),
  };
  const secretKeyBytes = createHash('sha256')
    .update(`my-agent-phone:my-host-grant:${bridgeToken}`)
    .digest();
  const secretKey = key => [key.ownerId, key.clientId, key.grantId].join('\u0000');
  const grantScope = (key, row) => Buffer.from(JSON.stringify([
    'web', key.ownerId, key.clientId, key.grantId, row.ownerId, row.clientId,
    ...targetKeys.map(k => row.target[k]),
  ]));
  const seal = (value, scope) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secretKeyBytes, iv);
    cipher.setAAD(scope);
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  };
  const open = (value, scope) => {
    if (typeof value !== 'string' || !value) return null;
    try {
      const bytes = Buffer.from(value, 'base64url');
      if (bytes.length < 28) return null;
      const decipher = createDecipheriv('aes-256-gcm', secretKeyBytes, bytes.subarray(0, 12));
      decipher.setAAD(scope);
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  };

  async function call(path, options = {}) {
    const claim = path === '/v1/phone/pairing/claim';
    const authorization = claim ? undefined : options.authorization || `Bearer ${bridgeToken}`;
    if (exchange) {
      let value;
      try {
        value = await exchange({
          method: options.method || 'GET',
          path,
          ...(authorization && { authorization }),
          ...(options.body === undefined ? {} : { body: options.body }),
        });
      } catch (error) {
        const code = error.code || error.message;
        if (phoneErrors.has(code)) throw Object.assign(new Error(phoneErrors.get(code)), { status: error.status || 502, code });
        fail(502, 'My Host bridge 请求失败');
      }
      return validateResponse(value);
    }
    const response = await fetchImpl(origin + path, {
      method: options.method || 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs || 15000),
      headers: {
        Accept: 'application/json',
        ...(authorization && { Authorization: authorization }),
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    let value;
    try { value = await response.json(); } catch { value = null; }
    if (!response.ok) {
      const message = phoneErrors.get(value?.error);
      if (message) throw Object.assign(new Error(message), { status: response.status, code: value.error });
      if (response.status === 404 || response.status === 501) unsupportedPhoneContract();
      fail(response.status, 'My Host bridge 请求失败');
    }
    if (response.status !== (claim ? 201 : 200)) {
      if (claim) fail(502, '电脑未确认本次配对');
      if (options.authorization) fail(502, 'My Host 没有确认原回复回执');
      fail(502, '电脑未确认本次授权操作');
    }
    return validateResponse(value);
  }

  async function makeBinding(value, identity, grantSecret = null) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    // Host grant identities belong to the computer-side bearer principal. The
    // web account/session is a separate local owner; only a secret saved under
    // that local identity proves that this browser claimed the grant.
    const binding = bindingShape(
      {
        ...value,
        ownerId: identity.ownerId,
        clientId: identity.clientId,
      },
      identity,
    );
    if (!binding || (value.platform !== undefined && value.platform !== 'web')) return null;
    const key = { ownerId: identity.ownerId, clientId: identity.clientId, grantId: binding.grantId };
    const secret = grantSecret || open(secretStore.get(key), grantScope(key, value));
    if (!secret) return null;
    binding.request = async (requestPath, body) => {
      if (binding.expiresAt <= Date.now()) fail(403, '此电脑的授权已过期，请重新配对');
      const request = parseRequestPath(requestPath);
      if (!['/v1/replies', '/v1/replies/status'].includes(request.path))
        unsupportedPhoneContract();
      if (request.query.hostId !== binding.target.hostId)
        fail(403, '请求电脑与当前授权不一致');
      let queryTarget;
      try { queryTarget = JSON.parse(request.query.target || 'null'); } catch { queryTarget = null; }
      if (!sameTarget(queryTarget, binding.target))
        fail(403, '请求运行目标与当前授权不一致');

      const route = phoneGrantRoute(binding.grantId);
      const authorization = `Phone ${secret}`;
      if (request.path === '/v1/replies/status') {
        if (body !== null && body !== undefined) fail(400, '回执查询不能包含请求正文');
        const ids = {
          hostId: request.query.hostId,
          threadId: request.query.threadId,
          clientMessageId: request.query.clientMessageId,
          clientOperationId: request.query.clientOperationId,
        };
        if (!operationId(ids.threadId) || !operationId(ids.clientMessageId) ||
            ids.clientOperationId !== ids.clientMessageId)
          fail(400, '原会话或操作编号无效');
        const search = new URLSearchParams(ids);
        const response = phoneOperation(
          await call(`${route}?${search}`, { method: 'GET', authorization }),
          binding,
          ids,
        );
        return replyInspection(response.replyInspection, binding.target, ids.hostId, ids.threadId, ids.clientMessageId);
      }

      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          body.hostId !== binding.target.hostId || !sameTarget(body.target, binding.target))
        fail(400, '回复目标与当前授权不一致');
      const ids = {
        hostId: body.hostId,
        threadId: body.threadId,
        clientMessageId: body.clientMessageId,
        clientOperationId: body.clientMessageId,
      };
      if (!operationId(ids.threadId) || !operationId(ids.clientMessageId) ||
          (body.clientOperationId !== undefined && body.clientOperationId !== ids.clientMessageId))
        fail(400, '原会话或操作编号无效');
      const payload = { ...body };
      delete payload.hostId;
      delete payload.target;
      delete payload.clientOperationId;
      const response = phoneOperation(
        await call(route, {
          method: 'POST',
          authorization,
          body: {
            path: request.path,
            target: binding.target,
            query: ids,
            body: payload,
          },
        }),
        binding,
        ids,
      );
      if (response.state !== 'accepted' || response.retry !== false || response.error !== null)
        fail(502, 'My Host 没有确认原回复回执');
      const check = replyInspection(response.replyInspection, binding.target, ids.hostId, ids.threadId, ids.clientMessageId);
      const receipt = checkReceipt(response.receipt, ids.hostId, ids.threadId, ids.clientMessageId);
      if (check.status !== 'accepted' ||
          (check.receipt?.turnId != null && receipt.turnId != null && check.receipt.turnId !== receipt.turnId) ||
          (check.receipt && (check.receipt.state === 'failed') !== (receipt.state === 'failed')))
        fail(502, 'My Host 没有确认原回复回执');
      return receipt;
    };
    return binding;
  }

  return {
    async authorized(identity) {
      if (!identity || typeof identity.ownerId !== 'string' || typeof identity.clientId !== 'string')
        fail(500, 'My Host 授权身份无效');
      const result = await call('/v1/phone/authorizations');
      if (result.version !== 1 || !Array.isArray(result.bindings))
        fail(502, 'My Host 授权列表版本不兼容');
      return (await Promise.all(result.bindings.map(value => makeBinding(value, identity)))).filter(Boolean);
    },

    async pair(identity, input) {
      if (!input || typeof input.code !== 'string' || !input.code.trim() || input.code.trim().length > 128)
        fail(400, '请输入电脑提供的配对码');
      const result = await call('/v1/phone/pairing/claim', {
        method: 'POST',
        body: { code: input.code.trim() },
      });
      const row = checkWebGrant(result);
      const binding = await makeBinding(row, identity, result.grantSecret);
      if (!binding) fail(502, 'My Host 返回的配对授权无效');
      const key = { ownerId: binding.ownerId, clientId: binding.clientId, grantId: binding.grantId };
      secretStore.set(key, seal(result.grantSecret, grantScope(key, row)));
      const requestedName = typeof input.name === 'string' ? input.name.trim().slice(0, 80) : '';
      if (requestedName && requestedName !== binding.name) {
        try {
          await this.rename(identity, binding.grantId, requestedName);
          binding.name = requestedName;
        } catch { binding.renamePending = true; } // Claim has already consumed the code.
      }
      return binding;
    },

    async revoke(identity, grantId) {
      if (typeof grantId !== 'string' || !grantId) fail(400, '授权编号无效');
      await call(`/v1/phone/authorizations/${encodeURIComponent(grantId)}`, {
        method: 'DELETE',
      });
      secretStore.delete({ ownerId: identity.ownerId, clientId: identity.clientId, grantId });
      return { ok: true };
    },

    async rename(identity, grantId, name) {
      if (typeof grantId !== 'string' || !grantId || typeof name !== 'string' || !name.trim())
        fail(400, '电脑名称无效');
      await call(`/v1/phone/authorizations/${encodeURIComponent(grantId)}`, {
        method: 'PATCH',
        body: { name: name.trim().slice(0, 80) },
      });
      return { ok: true };
    },
  };
}
