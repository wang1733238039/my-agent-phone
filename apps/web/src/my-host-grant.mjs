// Shared checks for the grant transport and the web directory. Persist the
// original Host identity separately from the browser's session identity.
export const targetKeys = ['agentId', 'hostId', 'workspaceId', 'runtimeId'];
export const sameTarget = (a, b) => targetKeys.every(k =>
  typeof a?.[k] === 'string' && a[k].trim() && a[k] === b?.[k]);
const verify = ok => {
  if (!ok) throw Object.assign(new Error('电脑返回的目标或回执不匹配，请核对原操作'), { status: 502 });
};
const lookupStates = new Set(['accepted', 'confirming', 'not-accepted', 'unavailable']);
const deliveryStates = new Set(['started', 'submitted', 'queued', 'steered', 'accepted', 'completed', 'failed']);
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function checkWebGrant(result) {
  const row = result?.grant;
  if (result?.version !== 1 || !record(row) || row.platform !== 'web' ||
      row.state !== 'active' || row.revokedAt !== null || row.target?.agentId !== 'codex' ||
      !sameTarget(row.target, row.target) ||
      ![row.ownerId, row.clientId, row.grantId].every(v => typeof v === 'string' && v.trim() && v.length <= 256) ||
      !/^[\w-]{1,128}$/.test(row.grantId) ||
      typeof result.grantSecret !== 'string' || !/^[\w-]{32,128}$/.test(result.grantSecret))
    throw Object.assign(new Error('请使用电脑上为网页确认的有效配对码'), { status: 502 });
  return { ...row, authorized: true, online: false, canControl: true, capabilities: ['reply'] };
}

export function checkReceipt(receipt, hostId, threadId, clientMessageId) {
  verify(record(receipt) && receipt.hostId === hostId && receipt.threadId === threadId &&
    receipt.clientMessageId === clientMessageId && deliveryStates.has(receipt.state) &&
    (receipt.turnId === null || typeof receipt.turnId === 'string') &&
    (receipt.error === null || typeof receipt.error === 'string'));
  return receipt;
}

export function replyInspection(value, target, hostId, threadId, clientMessageId) {
  verify(record(value) && value.version === 2 && value.hostId === hostId && value.threadId === threadId &&
    value.clientMessageId === clientMessageId && lookupStates.has(value.status) &&
    sameTarget(target, value.target) && typeof value.observedAt === 'string' && Number.isFinite(Date.parse(value.observedAt)));
  verify(value.evidence === null || record(value.evidence));
  verify(value.capturedTarget === null || sameTarget(target, value.capturedTarget));
  verify(value.fingerprintVersion === null || value.fingerprintVersion === 2);
  verify(value.fingerprint === null || (typeof value.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.fingerprint)));
  if (value.receipt !== null) checkReceipt(value.receipt, hostId, threadId, clientMessageId);
  return value;
}
