// Optional server-side adapter. Only an authenticated channel supplied by My Host
// may resolve a binding. Browser input cannot select a URL, transport or credential.
import { createHash } from 'node:crypto';
import { validThreadId } from './local-source.mjs';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const verify = ok => { if (!ok) fail(502, '电脑返回的目标或回执不匹配，请核对原操作'); };
const keys = ['agentId', 'hostId', 'workspaceId', 'runtimeId'];
const matches = (a, b) => keys.every(k => typeof a?.[k] === 'string' && a[k] && a[k] === b?.[k]);
const unknown = { state: 'unknown' };
const lookupStates = new Set(['accepted', 'confirming', 'not-accepted', 'unavailable']);
const deliveryStates = new Set(['started', 'submitted', 'queued', 'steered', 'accepted', 'completed', 'failed']);

function replyInspection(value, target, hostId, threadId, clientMessageId) {
  verify(value && typeof value === 'object' && !Array.isArray(value));
  verify(value.version === 2 && value.hostId === hostId && value.threadId === threadId &&
    value.clientMessageId === clientMessageId && lookupStates.has(value.status) &&
    matches(target, value.target) && typeof value.observedAt === 'string' && value.observedAt.length > 0);
  for (const key of ['evidence', 'capturedTarget', 'fingerprintVersion', 'fingerprint', 'receipt'])
    verify(Object.prototype.hasOwnProperty.call(value, key));
  verify(value.evidence === null || (value.evidence && typeof value.evidence === 'object' && !Array.isArray(value.evidence)));
  verify(value.capturedTarget === null || matches(target, value.capturedTarget));
  verify(value.fingerprintVersion === null || value.fingerprintVersion === 2);
  verify(value.fingerprint === null || (typeof value.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.fingerprint)));
  if (value.receipt !== null) {
    verify(value.receipt && typeof value.receipt === 'object' && !Array.isArray(value.receipt) &&
      value.receipt.hostId === hostId && value.receipt.threadId === threadId &&
      value.receipt.clientMessageId === clientMessageId && deliveryStates.has(value.receipt.state) &&
      Object.prototype.hasOwnProperty.call(value.receipt, 'turnId') &&
      Object.prototype.hasOwnProperty.call(value.receipt, 'error'));
  }
  return value;
}

// The device ID also partitions the page's pending receipts and cached views.
// A new binding or a change of runtime must not inherit the old partition.
function deviceId(binding) {
  const key = [binding.ownerId, binding.clientId, binding.grantId, ...keys.map(k => binding.target[k])];
  const hash = createHash('sha256').update(JSON.stringify(key)).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
}

export async function myHostDirectory(provider, ownerId, sessionId) {
  const clientId = createHash('sha256').update('my-agent-phone:web:' + sessionId).digest('hex');
  const identity = { ownerId, clientId };
  let bindings;
  try { bindings = await provider.authorized(identity); }
  catch (error) {
    if (error?.code === 'MY_HOST_PHONE_UNAVAILABLE') fail(503, error.message);
    fail(503, '暂时无法核对电脑授权');
  }
  const active = b => b?.ownerId === ownerId && b.clientId === clientId && b.authorized === true &&
    typeof b.grantId === 'string' && b.grantId && Number.isFinite(b.expiresAt) && b.expiresAt > Date.now() &&
    b.target?.agentId === 'codex' && keys.every(k => typeof b.target[k] === 'string' && b.target[k]);
  const byId = new Map();
  for (const b of bindings) {
    if (!active(b)) continue;
    const id = deviceId(b);
    verify(!byId.has(id));
    byId.set(id, b);
  }
  const guard = id => {
    const binding = byId.get(id);
    if (!binding || !active(binding)) fail(403, '此浏览器尚未获得这台电脑的授权，或授权已失效');
    return binding;
  };
  return {
    devices: [...byId].map(([id, b]) => ({ id, deviceId: id, name: b.name, computer: b.name,
      online: b.online === true, myHost: true, controls: false,
      canManage: typeof provider.rename === 'function' || typeof provider.revoke === 'function' })),
    capabilities: {
      pair: typeof provider.pair === 'function',
      rename: typeof provider.rename === 'function',
      revoke: typeof provider.revoke === 'function',
    },
    async pair(data) {
      if (typeof provider.pair !== 'function') fail(409, '当前 My Host 尚未开放手机配对');
      const name = typeof data?.name === 'string' ? data.name.trim() : '';
      if (name.length > 80) fail(400, '电脑名称应为 1–80 个字符');
      const binding = await provider.pair(identity, {
        code: typeof data?.code === 'string' ? data.code : '',
        name,
        platform: data?.platform === 'android' ? 'android' : 'web',
      });
      verify(binding?.ownerId === ownerId && binding?.clientId === clientId);
      return { ok: true, device: { id: deviceId(binding), name: binding.name, online: binding.online === true, myHost: true } };
    },
    async rename(id, data) {
      const binding = guard(id);
      if (typeof provider.rename !== 'function') fail(409, '当前 My Host 尚未开放电脑改名');
      const name = typeof data?.name === 'string' ? data.name.trim() : '';
      if (!name || name.length > 80) fail(400, '电脑名称应为 1–80 个字符');
      await provider.rename(identity, binding.grantId, name);
      return { ok: true };
    },
    async revoke(id) {
      const binding = guard(id);
      if (typeof provider.revoke !== 'function') fail(409, '当前 My Host 尚未开放电脑撤权');
      await provider.revoke(identity, binding.grantId);
      return { ok: true };
    },
    async route(id, method, path, query, data, controlsEnabled, sessionValid) {
      const binding = byId.get(id);
      const guard = () => {
        if (!sessionValid() || !active(binding) || deviceId(binding) !== id) fail(403, '此浏览器尚未获得这台电脑的授权，或授权已失效');
      };
      guard();
      const target = Object.fromEntries(keys.map(k => [k, binding.target[k]]));
      const { hostId } = target;
      const call = async (route, params = {}, body) => {
        guard();
        const search = new URLSearchParams({ hostId, target: JSON.stringify(target), ...params });
        const url = '/v1/' + route + (route === 'workspace' ? '' : '?' + search);
        let result;
        try { result = await binding.request(url, body); }
        catch (error) {
          if (error.status === 401 || error.status === 403) fail(403, '此电脑的授权已失效');
          fail(502, '无法确认电脑响应，请稍后核对');
        }
        guard();
        return result;
      };
      const workspace = await call('workspace');
      verify(matches(target, workspace.readTarget) && workspace.hostId === hostId);
      Object.assign(target, workspace.readTarget.account ? { account: workspace.readTarget.account } : {});
      const has = name => workspace.capabilities?.includes(name) === true;
      const controls = controlsEnabled && binding.canControl === true && has('reply') && workspace.runtimeConnected !== false;
      const desktop = has('desktop:creations') && controls;
      const status = { deviceId: id, computer: binding.name, online: true, lastSync: Date.now(), controls,
        capabilities: { myHost: true, createThread: desktop }, activeTurns: [], approvals: [] };
      if (method === 'POST' && !controls) fail(403, '当前电脑仅可查看');
      const threadView = t => {
        verify(t?.hostId === hostId && validThreadId(t.id));
        const project = workspace.projects.find(p => p.id === t.projectId);
        return { id: t.id, title: t.title, projectId: t.projectId, projectName: project?.name,
          cwd: project?.directory || '', updatedAt: Date.parse(t.updatedAt) || 0,
          local: t.canControl !== false, archived: t.archived === true, preview: t.preview || '' };
      };
      if (method === 'GET' && path === '/status') return status;
      if (method === 'GET' && path === '/models') return { models: [] };
      if (method === 'GET' && path === '/threads') {
        const all = workspace.threads.map(threadView);
        const q = (query.get('q') || '').trim().toLowerCase();
        const threads = all.filter(t => t.archived === (query.get('archived') === 'true') &&
          `${t.title}\n${t.preview}\n${t.projectName || ''}`.toLowerCase().includes(q));
        const projects = workspace.projects.map(p => ({ id: p.id, name: p.name, rootPaths: [null] }));
        return { ...status, threads, total: all.filter(t => !t.archived).length,
          archivedCount: all.filter(t => t.archived).length, sidebar: { projects } };
      }
      const command = path.match(/^\/commands\/([a-f\d-]+)$/i)?.[1];
      const lookup = method === 'GET' && validThreadId(command);
      if ((method === 'POST' && path === '/threads') || (lookup && query.get('kind') === 'creation')) {
        const clientOperationId = lookup ? command : data.requestId;
        const projectId = lookup ? query.get('projectId') || null : data.projectId ?? null;
        const validate = r => {
          verify(r?.hostId === hostId && r.clientOperationId === clientOperationId && r.projectId === projectId);
          return r;
        };
        let receipt;
        if (lookup) {
          receipt = validate(await call('desktop/creation-receipts', { id: command }));
        } else {
          if (!validThreadId(clientOperationId) || data.parentThreadId != null || data.rootPath != null ||
              !data.firstMessage?.trim?.() || data.firstMessage.length > 32000 ||
              (projectId !== null && !workspace.projects.some(p => p.id === projectId))) fail(400, '请选择原项目并输入首条消息');
          if (!desktop || (projectId === null && !has('desktop:creations:projectless')) ||
              (await call('desktop/creation-status')).available !== true) fail(409, '当前桌面暂时不能新建对话');
          const operation = { hostId, clientOperationId };
          receipt = validate(await call('desktop/creations', {}, { ...operation, projectId, text: data.firstMessage.trim(), attachments: [] }));
          if (receipt.phase === 'prepared' && !receipt.detached)
            receipt = validate(await call('desktop/creations/submit', {}, operation));
        }
        if (receipt.phase === 'rejected') return { state: 'failed', result: { error: '电脑拒绝了新建请求' } };
        if (receipt.phase !== 'confirmed' || receipt.detached) return unknown;
        verify(receipt.thread?.id === receipt.threadId && receipt.thread?.projectId === projectId);
        return { state: 'accepted', result: { thread: threadView(receipt.thread), firstMessageIncluded: true } };
      }
      if (lookup) {
        const threadId = query.get('threadId');
        if (!validThreadId(threadId)) fail(400, '缺少原会话编号');
        const check = await call('replies/status', { threadId, id: command });
        replyInspection(check, target, hostId, threadId, command);
        if (check.status !== 'accepted') return unknown;
        if (!check.receipt) return unknown;
        if (check.receipt.state === 'failed') return { state: 'failed', result: { error: check.receipt.error || '电脑拒绝了这条消息' } };
        if (!['started', 'submitted', 'queued', 'steered', 'accepted', 'completed'].includes(check.receipt.state)) return unknown;
        return { state: 'accepted', result: { delivery: check.receipt.state, turnId: check.receipt.turnId } };
      }
      const match = path.match(/^\/threads\/([a-f\d-]+)(?:\/(send|stop))?$/i);
      const threadId = match?.[1];
      if (!validThreadId(threadId)) fail(404, '这台电脑不支持此操作');
      const reply = (r, messageId) => {
        verify(r?.hostId === hostId && r.threadId === threadId && r.clientMessageId === messageId);
        if (r.state === 'failed') return { state: 'failed', result: { error: r.error || '电脑拒绝了这条消息' } };
        if (!['started', 'submitted', 'queued', 'steered', 'accepted', 'completed'].includes(r.state)) return unknown;
        return { state: 'accepted', result: { delivery: r.state, queued: r.state === 'queued', turnId: r.turnId } };
      };
      const thread = workspace.threads.find(t => t.id === threadId);
      if (!thread) fail(404, '找不到此对话');
      const view = threadView(thread);
      const history = await call('history', { threadId, window: 'latest-v1' });
      verify(history.hostId === hostId && history.threadId === threadId && matches(target, history.readTarget));
      const runtime = history.runtime;
      const turnId = runtime?.turnId;
      if (method === 'GET' && !match[2]) {
        const messages = history.messages.map(m => ({ id: m.id, role: m.role, text: m.text, time: m.createdAt }));
        return { ...status, thread: view, messages, total: messages.length, running: Boolean(turnId),
          activeTurns: turnId ? [{ threadId, turnId }] : [], execution: { verified: !!runtime, state: turnId ? 'running' : runtime?.state, turnId } };
      }
      if (method !== 'POST' || !match[2]) fail(404, '这台电脑不支持此操作');
      if (!view.local || view.archived || !runtime || runtime.canControl === false) fail(403, '此对话仅可查看');
      if (match[2] === 'stop') {
        if (!turnId || turnId !== data.turnId) fail(409, '当前任务已变化');
        await call('stop', {}, { hostId, threadId, turnId });
        return { ok: true };
      }
      if (!validThreadId(data.requestId) || typeof data.text !== 'string' || !data.text.trim() ||
          data.text.length > 32000 || data.attachmentIds?.length || data.model || !['auto', 'steer'].includes(data.mode))
        fail(400, '请选择默认模型并输入文字消息');
      const steer = data.mode === 'steer';
      if (steer && (!turnId || turnId !== data.expectedTurnId || !has('steer'))) fail(409, '当前任务已变化或不支持补充');
      if (!steer && (turnId || runtime.state !== 'idle')) fail(409, '请等待本轮结束再发送');
      return reply(await call('replies', {}, { hostId, threadId, target, clientMessageId: data.requestId,
        text: data.text.trim(), attachmentIds: [], mode: steer ? 'steer' : 'next-turn',
        ...(steer ? { expectedTurnId: turnId } : {}) }), data.requestId);
    },
  };
}
