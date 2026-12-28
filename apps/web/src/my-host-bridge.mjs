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
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      value.ownerId !== identity.ownerId || value.clientId !== identity.clientId ||
      typeof value.grantId !== 'string' || !value.grantId ||
      !Number.isFinite(value.expiresAt) || value.expiresAt <= Date.now() ||
      value.authorized !== true || typeof value.name !== 'string' || !value.name.trim())
    return null;
  const result = {
    ownerId: value.ownerId,
    clientId: value.clientId,
    grantId: value.grantId,
    name: value.name.trim().slice(0, 80),
    authorized: true,
    expiresAt: value.expiresAt,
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

/**
 * Creates the server-side provider used by the web app.
 *
 * The bridge token is server-only. Browsers receive neither this token nor the
 * Host device token. Every RPC is scoped by grantId and the full target.
 */
export function createMyHostBridge(config = {}) {
  const origin = baseUrl(config.baseUrl);
  const bridgeToken = String(config.token || '');
  if (!/^[A-Za-z0-9._~-]{16,512}$/.test(bridgeToken))
    fail(500, '缺少 My Host bridge 服务凭据');
  const fetchImpl = config.fetchImpl || fetch;

  async function call(path, options = {}) {
    const response = await fetchImpl(origin + path, {
      method: options.method || 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs || 15000),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    let value;
    try { value = await response.json(); } catch { value = null; }
    if ((response.status === 404 || response.status === 501) && path.startsWith('/v1/phone/')) {
      unsupportedPhoneContract();
    }
    if (!response.ok) fail(response.status, value?.error || 'My Host bridge 请求失败');
    return validateResponse(value);
  }

  function makeBinding(value, identity) {
    const binding = bindingShape(value, identity);
    if (!binding) return null;
    binding.request = async (requestPath, body) => {
      const request = parseRequestPath(requestPath);
      const result = await call(`/v1/phone/grants/${encodeURIComponent(binding.grantId)}/request`, {
        method: 'POST',
        body: {
          path: request.path,
          query: request.query,
          body: body === undefined ? null : body,
          target: binding.target,
        },
      });
      return validateResponse(result.result ?? result);
    };
    return binding;
  }

  return {
    async authorized(identity) {
      if (!identity || typeof identity.ownerId !== 'string' || typeof identity.clientId !== 'string')
        fail(500, 'My Host 授权身份无效');
      const query = new URLSearchParams({ ownerId: identity.ownerId, clientId: identity.clientId });
      const result = await call(`/v1/phone/authorizations?${query}`);
      if (result.version !== 1 || !Array.isArray(result.bindings))
        fail(502, 'My Host 授权列表版本不兼容');
      return result.bindings.map(value => makeBinding(value, identity)).filter(Boolean);
    },

    async pair(identity, input) {
      if (!input || typeof input.code !== 'string' || !input.code.trim())
        fail(400, '请输入电脑提供的配对码');
      const result = await call('/v1/phone/pairing/claim', {
        method: 'POST',
        body: {
          version: 1,
          ownerId: identity.ownerId,
          clientId: identity.clientId,
          platform: input.platform === 'android' ? 'android' : 'web',
          code: input.code.trim(),
          ...(typeof input.name === 'string' && input.name.trim() ? { name: input.name.trim().slice(0, 80) } : {}),
          ...(typeof input.publicKey === 'string' && input.publicKey ? { publicKey: input.publicKey } : {}),
        },
      });
      const binding = makeBinding(result.binding, identity);
      if (!binding) fail(502, 'My Host 返回的配对授权无效');
      return binding;
    },

    async revoke(identity, grantId) {
      if (typeof grantId !== 'string' || !grantId) fail(400, '授权编号无效');
      await call(`/v1/phone/authorizations/${encodeURIComponent(grantId)}`, {
        method: 'DELETE',
        body: { ownerId: identity.ownerId, clientId: identity.clientId },
      });
      return { ok: true };
    },

    async rename(identity, grantId, name) {
      if (typeof grantId !== 'string' || !grantId || typeof name !== 'string' || !name.trim())
        fail(400, '电脑名称无效');
      await call(`/v1/phone/authorizations/${encodeURIComponent(grantId)}`, {
        method: 'PATCH',
        body: { ownerId: identity.ownerId, clientId: identity.clientId, name: name.trim().slice(0, 80) },
      });
      return { ok: true };
    },
  };
}
