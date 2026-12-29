/* Results are scoped to account/device/thread and stored on this browser only. */
function resultBaseline() {
  const key = `codex-phone-result-baseline:${scopeKey('results')}`;
  try {
    const prior = Number(localStorage.getItem(key));
    if (prior > 0) return prior;
    const value = Date.now() - 86400000;
    localStorage.setItem(key, String(value)); return value;
  } catch { return Date.now() - 86400000; }
}
function hasUnreadResult(thread) {
  const activity = thread.activity;
  if (!activity?.resultKey || !activity.resultAt || activity.resultAt < resultBaseline()) return false;
  const scope = scopeKey(thread.id);
  if (state.resultSeen.has(`${scope}:${activity.resultKey}`) || activity.resultAt <= (state.resultReadAt.get(scope) || 0)) return false;
  try { return localStorage.getItem(`codex-phone-result-seen:${scope}`) !== activity.resultKey &&
    activity.resultAt > Number(localStorage.getItem(`codex-phone-result-read-at:${scope}`) || 0); }
  catch { return !state.resultSeen.has(`${scopeKey(thread.id)}:${activity.resultKey}`); }
}
function resultReceipt(threadId = state.selected, deviceId = state.deviceId) {
  if (deviceId !== state.deviceId) return null;
  const activity = state.threads.find(thread => thread.id === threadId)?.activity;
  return activity?.resultKey && activity.resultAt ? {
    scope: scopeKey(threadId, deviceId), resultKey: activity.resultKey, resultAt: activity.resultAt,
  } : null;
}
function rememberReadResult(receipt) {
  if (!receipt) return;
  const { scope, resultKey, resultAt } = receipt;
  state.resultSeen.add(`${scope}:${resultKey}`);
  let readAt = Math.max(state.resultReadAt.get(scope) || 0, resultAt);
  try {
    readAt = Math.max(readAt, Number(localStorage.getItem(`codex-phone-result-read-at:${scope}`)) || 0);
    localStorage.setItem(`codex-phone-result-seen:${scope}`, resultKey);
    localStorage.setItem(`codex-phone-result-read-at:${scope}`, String(readAt));
  } catch {}
  state.resultReadAt.set(scope, readAt);
  renderList();
}
function resultState(thread) {
  if (state.status.activeTurns?.some(t => t.threadId === thread.id)) return { text: '正在执行', kind: 'running' };
  if (thread.historyAvailable === false) return { text: '历史不可用', kind: 'warning' };
  if (thread.local === false && thread.historyAvailable === true) return { text: '工作目录不可用', kind: 'warning' };
  const value = thread.activity?.state;
  const states = { completed: ['已完成', 'completed'], interrupted: ['已中断', 'warning'], failed: ['失败', 'warning'],
    unconfirmed: ['执行状态未确认', 'neutral'], idle: ['空闲', 'neutral'] };
  const [text, kind] = states[value] || ['状态未确认', 'neutral'];
  return { text, kind };
}
function resultGroups() {
  if (state.resultFilter !== 'unread' || state.view === 'archived') return state.groups;
  const ids = state.threads.filter(hasUnreadResult).sort((a, b) => b.activity.resultAt - a.activity.resultAt).map(t => t.id);
  return ids.length ? [{ id: 'new-results', kind: 'results', name: '未读结果 · 最新在前', expanded: true, threadIds: ids }] : [];
}
function renderResultControls() {
  const count = state.threads.filter(t => !t.archived && hasUnreadResult(t)).length;
  $('unread-count').textContent = String(count);
  $('result-filters').hidden = state.view === 'archived';
  document.querySelectorAll('[data-result-filter]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.resultFilter === state.resultFilter));
  });
  const supported = state.status.capabilities?.createThread;
  $('new-thread-button').disabled = !state.deviceId || !state.status.online || !state.status.controls || (state.myHost && !supported);
  $('new-thread-button').title = supported ? '新建对话' : state.myHost ? '当前授权暂不支持新建对话' : '此电脑需更新连接程序才能新建';
}
function appendResultStatus(row, thread) {
  const status = resultState(thread), box = el('span', 'thread-result-status');
  if (hasUnreadResult(thread)) { box.append(el('span', 'result-badge unread', '有新结果')); row.classList.add('has-unread-result'); }
  box.append(el('span', `result-badge ${status.kind}`, status.text));
  if (thread.activity?.resultAt) box.append(el('time', '', `回复 ${date(thread.activity.resultAt, true)}`));
  row.append(box);
}
function markResultRead() {
  const thread = state.threads.find(t => t.id === state.selected), activity = thread?.activity, box = $('messages');
  if (!hasUnreadResult(thread || {}) || document.hidden || $('chat').hidden || document.querySelector('dialog[open]') || !state.detail) return;
  const messages = state.detail.messages || [];
  // A later reply acknowledges the previous result even while the next task is running.
  if (messages.some(message => message.role === 'user' && Date.parse(message.time) > activity.resultAt)) {
    rememberReadResult(resultReceipt()); return;
  }
  const bounds = box.getBoundingClientRect();
  for (const marker of box.querySelectorAll('.result-read-marker')) {
    const message = messages[Number(marker.dataset.messageIndex)], end = marker.getBoundingClientRect();
    if (!message || end.bottom < bounds.top || end.top > bounds.bottom || end.width === 0) continue;
    if (Date.parse(message.time) >= activity.resultAt - 1000) { rememberReadResult(resultReceipt()); return; }
  }
}
function syncResultNotice(previous, incoming) {
  if (!state.listReady) { state.listReady = true; return; }
  const old = new Map(previous.map(t => [t.id, t.activity?.resultKey]));
  const fresh = incoming.filter(t => t.activity?.resultAt >= Date.now() - 60000 &&
    t.activity.resultKey && t.activity.resultKey !== old.get(t.id) && hasUnreadResult(t));
  if (fresh.length && !document.hidden) notice(`${fresh.length} 个会话有新结果，点“未读结果”查看`);
}
document.querySelectorAll('[data-result-filter]').forEach(button => button.addEventListener('click', () => {
  state.resultFilter = button.dataset.resultFilter; renderList(); $('thread-list').scrollTop = 0;
}));
document.getElementById('messages').addEventListener('scroll', () => markResultRead(), { passive: true });
const resultReadObserver = new IntersectionObserver(() => markResultRead(), { root: document.getElementById('messages') });
function observeReadResults() {
  resultReadObserver.disconnect();
  document.querySelectorAll('.result-read-marker').forEach(marker => resultReadObserver.observe(marker));
}
window.addEventListener('storage', event => {
  if (event.key?.startsWith('codex-phone-result-')) renderList();
});

function creationReceiptKey(deviceId = state.deviceId) { return `codex-phone-create:${scopeKey('new', deviceId)}`; }
function readCreationReceipt(deviceId = state.deviceId) {
  try {
    const receipt = JSON.parse(localStorage.getItem(creationReceiptKey(deviceId)) || 'null');
    if (receipt) return receipt;
  } catch {}
  const dialog = $('new-thread-dialog');
  return dialog.createReceipt?.deviceId === deviceId ? dialog.createReceipt.data : null;
}
function saveCreationReceipt(deviceId, receipt) {
  try { localStorage.setItem(creationReceiptKey(deviceId), JSON.stringify(receipt)); return true; } catch { return false; }
}
function clearCreationReceipt(deviceId) {
  try { localStorage.removeItem(creationReceiptKey(deviceId)); } catch {}
  const dialog = $('new-thread-dialog');
  if (dialog.createReceipt?.deviceId === deviceId) dialog.createReceipt = null;
}
function creationRequest(receipt) {
  return { requestId: receipt.requestId, title: receipt.title, projectId: receipt.projectId, rootPath: receipt.rootPath,
    ...(receipt.myHost ? { firstMessage: receipt.firstMessage } : {}) };
}
function updateCreateButton() {
  const deviceId = $('new-thread-dialog').dataset.deviceId || state.deviceId, receipt = readCreationReceipt(deviceId);
  $('create-thread-submit').textContent = receipt
    ? receipt.threadId ? '核对首条发送' : '核对上次创建'
    : state.myHost || $('new-thread-first-message').value.trim() ? '创建并发送' : '创建并打开';
}
function showCreateDialog() {
  if (!state.status.online || !state.status.controls) { notice('请先连接有操作权限的电脑'); return; }
  if (!state.status.capabilities?.createThread) { notice('请先把这台电脑的连接程序更新到 0.5.0，设备身份无需重新配对'); return; }
  const dialog = $('new-thread-dialog'); dialog.dataset.deviceId = state.deviceId;
  const receipt = readCreationReceipt(state.deviceId);
  $('new-thread-computer').textContent = `创建到：${deviceName(state.deviceId)}`;
  const select = $('new-thread-project'), options = [];
  for (const p of state.projects) for (const root of p.rootPaths || []) options.push({
    projectId: p.id, rootPath: root, label: `${p.name}${p.rootPaths.length > 1 ? ` · ${root}` : ''}`
  });
  options.push({ projectId: null, rootPath: null, label: '无项目（独立工作区）' });
  select.replaceChildren(...options.map((option, index) => { const node = new Option(option.label, JSON.stringify({ projectId: option.projectId, rootPath: option.rootPath })); node.selected = index === 0; return node; }));
  const current = state.threads.find(t => t.id === state.selected)?.projectId;
  if (current) for (const node of select.options) if (JSON.parse(node.value).projectId === current) { node.selected = true; break; }
  if (receipt) {
    for (const node of select.options) {
      const option = JSON.parse(node.value);
      if (option.projectId === receipt.projectId && option.rootPath === receipt.rootPath) { node.selected = true; break; }
    }
  }
  $('new-thread-name').value = receipt?.title || '';
  $('new-thread-name').closest('label').hidden = state.myHost;
  $('new-thread-first-message').required = state.myHost;
  $('new-thread-first-message').closest('label').querySelector('span').textContent = state.myHost ? '发送时才会创建对话' : '可选；留空可先创建空对话';
  $('new-thread-first-message').value = receipt?.firstMessage || '';
  for (const id of ['new-thread-project', 'new-thread-name', 'new-thread-first-message']) $(id).disabled = Boolean(receipt);
  $('new-thread-error').hidden = true;
  updateCreateButton(); $('create-thread-submit').disabled = false;
  dialog.showModal();
  if (!state.resultFilter) state.resultFilter = 'all';
}
document.getElementById('new-thread-button').addEventListener('click', showCreateDialog);
document.getElementById('new-thread-first-message').addEventListener('input', updateCreateButton);
async function openCreatedThread(deviceId, threadId, receipt) {
  if (receipt.myHost || !receipt.firstMessage?.trim()) clearCreationReceipt(deviceId);
  $('new-thread-dialog').close();
  if (deviceId !== state.deviceId) { notice(`${deviceName(deviceId)}：对话已创建，请切换电脑查看`); return; }
  state.resultFilter = 'all'; state.view = 'recent'; $('search').value = '';
  document.querySelectorAll('[data-view]').forEach(b => { const active = b.dataset.view === 'recent'; b.classList.toggle('active', active); if (active) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  $('list-title').textContent = '会话';
  await loadList(); await openThread(threadId);
  if (receipt.myHost) { notice('对话已创建，首条消息已提交'); return; }
  if (receipt.firstMessage?.trim()) {
    $('message').value = receipt.firstMessage; state.drafts.set(selectedKey(), receipt.firstMessage); updateComposer();
    await sendCreatedThreadFirstMessage(deviceId, threadId, receipt);
  }
  else notice(receipt.warning || '新对话已创建，发送第一条消息即可开始');
}
async function sendCreatedThreadFirstMessage(deviceId, threadId, receipt) {
  const text = receipt.firstMessage.trim(), sendId = receipt.sendRequestId;
  if (!text || !sendId) throw new Error('首条消息的操作记录不完整，请先核对新对话');
  const pendingKey = `codex-phone-pending:${scopeKey(threadId, deviceId)}`;
  const pending = { id: sendId, submitted: receipt.firstMessage, attachmentIds: [], createdAt: receipt.createdAt };
  let entries = [];
  try { const parsed = JSON.parse(localStorage.getItem(pendingKey) || '[]'); entries = Array.isArray(parsed) ? parsed : parsed ? [parsed] : []; } catch {}
  const existing = entries.find(item => item.id === sendId);
  if (existing && (existing.submitted !== pending.submitted || existing.attachmentIds?.length)) {
    throw new Error('首条消息操作编号与已保存内容不一致，已停止提交');
  }
  if (!existing) entries.push(pending);
  try { localStorage.setItem(pendingKey, JSON.stringify(entries)); }
  catch { throw new Error('无法在本机保存首条消息回执，尚未提交；请允许此网站保存数据后重试'); }
  clearCreationReceipt(deviceId);
  const operationKey = scopeKey(threadId, deviceId), isCurrent = () => deviceId === state.deviceId && threadId === state.selected;
  state.sending.add(operationKey);
  if (isCurrent()) { state.pending = readPending(threadId, deviceId); updateComposer(); }
  try {
    let response = await deviceApi(`/commands/${sendId}`, undefined, deviceId);
    if (response.state === 'not_found') {
      response = await deviceApi(`/threads/${threadId}/send`, { text, requestId: sendId, attachmentIds: [], mode: 'auto' }, deviceId);
    }
    if (response.state === 'accepted') {
      clearPending(threadId, deviceId, sendId);
      if (deviceId === state.deviceId && threadId === state.selected) await loadDetail(true);
      delivery(deliveryText(response.result)); notice(`${deviceName(deviceId)}：首条消息已提交`);
    } else if (response.state === 'failed') {
      clearPending(threadId, deviceId, sendId);
      if (deviceId === state.deviceId && threadId === state.selected) {
        $('message').value = receipt.firstMessage; state.drafts.set(selectedKey(), receipt.firstMessage); updateComposer();
      }
      delivery(response.result?.error || '首条消息未提交，可编辑后重试', true);
    } else {
      if (deviceId === state.deviceId && threadId === state.selected) {
        $('message').value = receipt.firstMessage; state.drafts.set(selectedKey(), receipt.firstMessage); updateComposer();
      }
      delivery('首条消息回执待核对；请勿重复发送原文。', true);
    }
  } catch (error) {
    if (error.status && error.status < 500) {
      clearPending(threadId, deviceId, sendId);
      if (deviceId === state.deviceId && threadId === state.selected) {
        $('message').value = receipt.firstMessage; state.drafts.set(selectedKey(), receipt.firstMessage); updateComposer();
      }
    }
    delivery(error.status ? error.message : '首条消息结果尚未确认，请核对回执，不要重复提交。', true);
    notice(`${deviceName(deviceId)}：${error.message}`);
  } finally {
    state.sending.delete(operationKey);
    if (isCurrent()) { state.pending = readPending(threadId, deviceId); updateComposer(); }
  }
}
document.getElementById('new-thread-form').addEventListener('submit', async event => {
  event.preventDefault();
  const deviceId = $('new-thread-dialog').dataset.deviceId, button = $('create-thread-submit');
  if (button.disabled) return;
  button.disabled = true; $('new-thread-error').hidden = true;
  let receipt = readCreationReceipt(deviceId);
  receipt ||= $('new-thread-dialog').createReceipt?.deviceId === deviceId ? $('new-thread-dialog').createReceipt.data : null;
  try {
    let response;
    if (receipt?.threadId) {
      response = { state: 'accepted', result: { thread: { id: receipt.threadId } } };
    } else if (receipt) {
      const query = receipt.myHost ? `?kind=creation&projectId=${encodeURIComponent(receipt.projectId || '')}` : '';
      response = await deviceApi(`/commands/${receipt.requestId}${query}`, undefined, deviceId);
      if (!receipt.myHost && response.state === 'not_found') {
        // Only re-submit the same immutable request when the server has no record.
        response = await deviceApi('/threads', creationRequest(receipt), deviceId);
      }
    } else {
      const project = JSON.parse($('new-thread-project').value), firstMessage = $('new-thread-first-message').value;
      if (state.myHost && !firstMessage.trim()) throw new Error('请输入首条消息');
      receipt = { requestId: uuid(), myHost: state.myHost, sendRequestId: !state.myHost && firstMessage.trim() ? uuid() : null, title: $('new-thread-name').value.trim(),
        ...project, firstMessage, createdAt: Date.now() };
      // A first message must not be lost if the page closes between creation and send.
      // Require a durable operation receipt before creating a thread that carries one.
      if (!saveCreationReceipt(deviceId, receipt)) {
        if (firstMessage.trim()) throw new Error('无法在本机保存首条消息恢复记录，尚未创建；请允许此网站保存数据后重试');
        $('new-thread-dialog').createReceipt = { deviceId, data: receipt };
      }
      response = await deviceApi('/threads', creationRequest(receipt), deviceId);
    }
    if (response.state === 'accepted' && response.result?.thread?.id) {
      receipt = { ...receipt, threadId: response.result.thread.id, warning: response.result.warning || receipt.warning };
      if (receipt.firstMessage?.trim() && !saveCreationReceipt(deviceId, receipt)) {
        $('new-thread-dialog').createReceipt = { deviceId, data: receipt };
        throw new Error('新对话已创建，但无法保存首条消息恢复记录；请保持页面打开后重试');
      }
      await openCreatedThread(deviceId, response.result.thread.id, receipt);
    } else if (response.state === 'failed') {
      clearCreationReceipt(deviceId);
      throw new Error(response.result?.error || '创建失败，可以重试');
    } else {
      button.textContent = '核对上次创建结果';
      throw new Error('创建结果尚未确认，请稍后点此核对，不会重复创建。也可返回列表查看。');
    }
  } catch (error) {
    if (error.status && error.status < 500 && !receipt?.myHost) clearCreationReceipt(deviceId);
    $('new-thread-error').textContent = error.message; $('new-thread-error').hidden = false;
  } finally { button.disabled = false; }
});
