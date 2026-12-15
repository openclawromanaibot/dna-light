'use strict';

const { isIncidentMessage } = require('./incident');
const crypto = require('node:crypto');
const { runIncident } = require('./runtime');
const { createDnaLifecycleBridge } = require('./dna-lifecycle-bridge');
const { renderNotice, renderEnforcementNotice } = require('./notice');
const { runOpenCode } = require('./opencode');
const { buildInvestigationTask, parseVerdict, investigatorConfig } = require('./investigator');
const { createEnforcement } = require('./enforcement');
const { collectFacts, gatewayLogPath } = require('./facts');
const path = require('node:path');
const os = require('node:os');

const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_SEEN_MESSAGES = 500;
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

// Relevant context: the turn immediately before the marked message (the
// behaviour being reported) plus the agent's handling of the report. Older
// history and the marked message itself are excluded; the core bounds length.
const boundedTurnLog = (messages, markerIndex) => {
  let start = markerIndex;
  for (let index = markerIndex - 1; index >= 0; index -= 1) {
    if (isRecord(messages[index]) && messages[index].role === 'user') {
      start = index;
      break;
    }
  }
  return [...messages.slice(start, markerIndex), ...messages.slice(markerIndex + 1)]
    .map(message => JSON.stringify(message)).join('\n').trim();
};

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
 * Detection, owner authentication and turn correlation are automatic. The
 * bridge hands confirmed recurrences to the existing DNA L2 lifecycle; when
 * that lifecycle is unavailable the run stops before any model call.
 */
function createOpenClawAdapter({
  api, agentId, analyze = runIncident, now = Date.now,
  bridge = createDnaLifecycleBridge({ api, agentId }),
  opencode = {}, runAgent = runOpenCode, facts = collectFacts, homeDir = os.homedir(),
  enforcement = createEnforcement({
    agentId, now, homeDir, opencode, runOpenCode: runAgent,
    storeDir: () => { const root = bridge.workspaceRoot?.(); return root ? path.join(root, 'state', 'dna-light') : null; },
  }),
}) {
  const pending = new Map();
  const background = new Set();
  // One analysis per source message: redelivered events are ignored.
  const seen = new Set();
  const remember = key => {
    seen.add(key);
    if (seen.size > MAX_SEEN_MESSAGES) seen.delete(seen.values().next().value);
  };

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

    const key = source.sessionKey + '\n' + source.messageId;
    if (seen.has(key)) return;
    remember(key);

    prunePending();
    const queue = pending.get(source.sessionKey) ?? [];
    queue.push({ content, source, receivedAt: now() });
    pending.set(source.sessionKey, queue);
  };

  const captureGeneration = async sessionKey => {
    try {
      const capture = api.runtime?.system?.captureSessionGeneration;
      return typeof capture === 'function' ? await capture({ agentId, sessionKey }) ?? null : null;
    } catch {
      return null;
    }
  };

  // Post a notice to the owner's chat through the documented session-notice API.
  // Delivery is best effort: it never changes the outcome it reports.
  const postNotice = async (generation, text, data, idempotencyKey) => {
    let outcome;
    try {
      const post = api.runtime?.system?.postSessionNotice;
      if (!generation || typeof post !== 'function') {
        outcome = { status: 'failed', stage: 'capture' };
      } else {
        const posted = await post({
          generation, notice: { type: data.type, text, data }, idempotencyKey, deliver: {},
        });
        outcome = { status: posted?.status ?? 'failed', delivered: posted?.delivered === true,
          reason: posted?.reason ?? posted?.stage ?? null };
      }
    } catch {
      outcome = { status: 'failed', stage: 'post' };
    }
    api.logger?.info?.('dna-light incident notice: ' + JSON.stringify(outcome));
  };

  const notifyOwner = async (generation, result, ref) => {
    const text = renderNotice(result);
    if (!text) return;
    await postNotice(generation, text, {
      type: 'incident-result', ok: result.ok === true, stage: result.stage ?? null, reason: result.reason ?? null,
      verdict: result.verdict?.verdict ?? null, status: result.activation?.status ?? null,
      proposalId: result.activation?.proposalId ?? null, enforcementId: result.enforcement?.id ?? null,
    }, 'dna-light:' + ref);
  };

  const processIncident = async (item, runtimeLog) => {
    const { source, content } = item;
    const logRef = 'turn:' + source.sessionKey + ':' + source.messageId;
    const ref = crypto.createHash('sha256').update(source.sessionKey + '\n' + source.messageId).digest('hex');
    const ownerStillAllowed = () => {
      const currentSource = sourceFrom({ messageId: source.messageId }, source, agentId);
      return Boolean(currentSource && ownerAllowed(api, currentSource));
    };
    const host = {
      authenticateOwner: async () => {
        if (!ownerStillAllowed()) return { ok: false };
        return { ok: true, ownerId: source.channelId + ':' + source.senderId, logRef };
      },
      readRuntimeLog: async requested => requested === logRef ? runtimeLog : null,
      // The investigator: OpenCode with read-only file access, charged once to the DNA budget.
      investigate: async ({ message, log, context }) => {
        if (!await bridge.beforeProviderCall()) return { ok: false, reason: 'provider-budget-exhausted' };
        const workspace = bridge.workspaceRoot?.();
        if (!workspace) return { ok: false, reason: 'dna-lifecycle-unavailable' };
        const task = buildInvestigationTask({
          message, turnLog: log, facts: await facts(), workspace, logPath: gatewayLogPath(homeDir), agentId, context,
        });
        const run = await runAgent({
          task, config: investigatorConfig(), cwd: workspace,
          workDir: path.join(workspace, 'state', 'dna-light', 'opencode', 'investigate-' + ref.slice(0, 16)),
          title: 'dna-investigate-' + ref.slice(0, 16), timeoutMs: opencode.investigateTimeoutMs ?? 15 * 60 * 1000,
          model: opencode.investigatorModel, command: opencode.command,
        });
        if (!run.ok) return run;
        return parseVerdict(run.text, { workspace, context });
      },
      proposeEnforcement: async verdict => enforcement.propose({ verdict, ref }),
      // Refuses (before any model call) unless the DNA lifecycle and a granted skill are available.
      preflightL2: async () => bridge.preflight({ ref }),
      applyL2: async rule => bridge.apply({
        analysis: rule, ref, evidence: content + '\n' + runtimeLog, ownerStillAllowed,
      }),
    };

    // Capture the session before the work so a reset session gets no stale notice.
    const generation = await captureGeneration(source.sessionKey);
    const result = await analyze({ event: { content }, host });
    const activation = result.activation ?? {};
    api.logger?.info?.('dna-light incident run: ' + JSON.stringify({
      ok: result.ok === true,
      stage: result.stage ?? 'analysis',
      reason: result.reason ?? null,
      verdict: result.verdict?.verdict ?? null,
      enforcementId: result.enforcement?.id ?? null,
      status: activation.status ?? null,
      incidentId: activation.incidentId ?? null,
      proposalId: activation.proposalId ?? null,
      sessionKey: source.sessionKey,
      messageId: source.messageId,
    }));
    await notifyOwner(generation, result, ref);
    return result;
  };

  const onAgentEnd = (event, context) => {
    const sessionKey = context?.sessionKey;
    if (typeof sessionKey !== 'string' ||
        (context?.agentId !== undefined && context.agentId !== agentId) ||
        !sessionKey.startsWith('agent:' + agentId + ':')) return;

    const queue = pending.get(sessionKey);
    if (!queue?.length) return;
    if (event?.success !== true) {
      // Keep the incident pending for a later successful turn, but make the skip visible.
      api.logger?.info?.('dna-light incident waiting: turn did not complete successfully');
      return;
    }
    const index = queue.findIndex(item => matchingUserMessageIndex(event.messages, item.content) >= 0);
    if (index < 0) return;

    const [item] = queue.splice(index, 1);
    if (queue.length) pending.set(sessionKey, queue);
    else pending.delete(sessionKey);

    const turnIndex = matchingUserMessageIndex(event.messages, item.content);
    const runtimeLog = boundedTurnLog(event.messages, turnIndex);
    if (!runtimeLog) {
      api.logger?.info?.('dna-light incident skipped: no runtime context in the completed turn');
      return;
    }

    const task = processIncident(item, runtimeLog).catch(() => {
      api.logger?.warn?.('dna-light incident processing failed safely');
    });
    background.add(task);
    task.finally(() => background.delete(task));
  };

  /**
   * `/dnaenforce <id>`: the owner's confirmation that starts an enforcement plan.
   * Answers at once; the OpenCode report arrives later as a session notice.
   */
  const onEnforceCommand = async ctx => {
    const source = { channelId: ctx?.channel, senderId: ctx?.senderId };
    const isOwner = ctx?.senderIsOwner !== false && typeof source.channelId === 'string' &&
      typeof source.senderId === 'string' && ownerAllowed(api, source);
    if (!isOwner) return { text: 'Команда доступна только владельцу.' };
    const id = String(ctx?.args ?? '').trim().toLowerCase();
    if (!/^[a-f0-9]{8}$/.test(id)) return { text: 'Использование: /dnaenforce <id из уведомления DNA Light>' };
    const plan = enforcement.get(id);
    if (!plan) return { text: 'План принуждения ' + id + ' не найден (планы хранятся 7 дней).' };
    if (plan.status !== 'awaiting-owner') return { text: 'План ' + id + ' уже в статусе ' + plan.status + '.' };
    try {
      ctx.assertOwnerCurrent?.();
    } catch {
      return { text: 'Команда доступна только владельцу.' };
    }
    const sessionKey = typeof ctx.sessionKey === 'string' && ctx.sessionKey.startsWith('agent:' + agentId + ':')
      ? ctx.sessionKey : 'agent:' + agentId + ':main';
    const generation = await captureGeneration(sessionKey);
    const task = enforcement.execute(id).then(async result => {
      api.logger?.info?.('dna-light enforcement run: ' + JSON.stringify({
        id, ok: result.ok, status: result.plan?.status ?? null, reason: result.reason ?? result.plan?.reason ?? null,
      }));
      await postNotice(generation, renderEnforcementNotice({ id, ...result }), {
        type: 'enforcement-result', id, status: result.plan?.status ?? null,
      }, 'dna-light:enforce:' + id);
    }).catch(() => api.logger?.warn?.('dna-light enforcement failed safely'));
    background.add(task);
    task.finally(() => background.delete(task));
    return { text: 'Запускаю принуждение ' + id + ' через OpenCode. Отчёт придёт сюда.' };
  };

  return {
    onMessageReceived,
    onAgentEnd,
    onEnforceCommand,
    waitForBackground: () => Promise.all([...background]),
  };
}

module.exports = { createOpenClawAdapter };
