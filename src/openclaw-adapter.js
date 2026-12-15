'use strict';

const { isIncidentMessage } = require('./incident');
const { runIncident } = require('./runtime');

const PENDING_TTL_MS = 10 * 60 * 1000;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const messageText = value => {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.filter(isRecord).map(part => typeof part.text === 'string' ? part.text : '')
    .filter(Boolean).join('\n');
};

const matchingUserMessageIndex = (messages, content) =>
  Array.isArray(messages)
    ? messages.findLastIndex(message =>
      isRecord(message) && message.role === 'user' && messageText(message.content) === content)
    : -1;

const boundedTurnLog = (messages, startIndex) =>
  messages.slice(startIndex + 1).map(message => JSON.stringify(message)).join('\n').trim();

const sourceFrom = (event, context, agentId) => {
  const source = {
    channelId: context?.channelId,
    senderId: context?.senderId,
    conversationId: context?.conversationId,
    messageId: context?.messageId ?? event?.messageId,
    sessionKey: context?.sessionKey,
    accountId: context?.accountId,
  };
  if (context?.agentId !== undefined && context.agentId !== agentId) return null;
  if (typeof source.channelId !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(source.channelId) ||
      typeof source.senderId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(source.senderId) ||
      typeof source.messageId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(source.messageId) ||
      typeof source.sessionKey !== 'string') return null;
  if (source.conversationId !== source.channelId + ':' + source.senderId) return null;
  if (!source.sessionKey.startsWith('agent:' + agentId + ':')) return null;
  if (source.accountId !== undefined &&
      (typeof source.accountId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(source.accountId))) return null;
  return source;
};

const ownerAllowed = (api, source) => {
  try {
    const allowFrom = api.runtime.config.current()?.commands?.ownerAllowFrom;
    return Array.isArray(allowFrom) && allowFrom.includes(source.channelId + ':' + source.senderId);
  } catch {
    return false;
  }
};

/**
 * OpenClaw event adapter.
 * Analysis is automatic; L2 activation intentionally fails closed until a
 * supported bridge into the existing DNA owner/review-gated executor exists.
 */
function createOpenClawAdapter({ api, agentId, analyze = runIncident, now = Date.now }) {
  const pending = new Map();
  const background = new Set();

  const prunePending = () => {
    for (const [key, queue] of pending) {
      const fresh = queue.filter(item => now() - item.receivedAt <= PENDING_TTL_MS);
      if (fresh.length) pending.set(key, fresh);
      else pending.delete(key);
    }
  };

  const onMessageReceived = (event, context) => {
    const content = typeof event?.content === 'string' ? event.content : '';
    if (!isIncidentMessage(content)) return;
    const source = sourceFrom(event, context, agentId);
    if (!source || !ownerAllowed(api, source)) return;

    prunePending();
    const queue = pending.get(source.sessionKey) ?? [];
    queue.push({ content, source, receivedAt: now() });
    pending.set(source.sessionKey, queue);
  };

  const processIncident = async (item, runtimeLog) => {
    const { source, content } = item;
    const logRef = 'turn:' + source.sessionKey + ':' + source.messageId;
    const host = {
      authenticateOwner: async () => {
        const currentSource = sourceFrom({ messageId: source.messageId }, source, agentId);
        if (!currentSource || !ownerAllowed(api, currentSource)) return { ok: false };
        return { ok: true, ownerId: source.channelId + ':' + source.senderId, logRef };
      },
      readRuntimeLog: async ref => ref === logRef ? runtimeLog : null,
      complete: async request => {
        const response = await api.runtime.llm.complete(request);
        if (!response || typeof response !== 'object' ||
            typeof response.text !== 'string' || response.text.length > 1024 * 1024 ||
            response.stopReason === 'error' || response.stopReason === 'length') {
          throw new Error('invalid-host-model-completion');
        }
        return response.text;
      },
      applyL2: async () => ({
        ok: false,
        reason: 'owner-gated-l2-mutation-bridge-unavailable',
      }),
    };

    const result = await analyze({ event: { content }, host });
    api.logger?.info?.('dna-light incident run: ' + JSON.stringify({
      ok: result.ok === true,
      stage: result.stage ?? 'analysis',
      reason: result.reason ?? null,
      sessionKey: source.sessionKey,
      messageId: source.messageId,
    }));
    return result;
  };

  const onAgentEnd = (event, context) => {
    const sessionKey = context?.sessionKey;
    if (event?.success !== true || typeof sessionKey !== 'string' ||
        (context?.agentId !== undefined && context.agentId !== agentId) ||
        !sessionKey.startsWith('agent:' + agentId + ':')) return;

    const queue = pending.get(sessionKey);
    if (!queue?.length) return;
    const index = queue.findIndex(item => matchingUserMessageIndex(event.messages, item.content) >= 0);
    if (index < 0) return;

    const [item] = queue.splice(index, 1);
    if (queue.length) pending.set(sessionKey, queue);
    else pending.delete(sessionKey);

    const turnIndex = matchingUserMessageIndex(event.messages, item.content);
    const runtimeLog = boundedTurnLog(event.messages, turnIndex);
    if (!runtimeLog) return;

    const task = processIncident(item, runtimeLog).catch(() => {
      api.logger?.warn?.('dna-light incident processing failed safely');
    });
    background.add(task);
    task.finally(() => background.delete(task));
  };

  return {
    onMessageReceived,
    onAgentEnd,
    waitForBackground: () => Promise.all([...background]),
  };
}

module.exports = { createOpenClawAdapter };
