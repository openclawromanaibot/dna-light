'use strict';

const { isIncidentMessage, mentionsIncident } = require('./incident');
const crypto = require('node:crypto');
const { runIncident } = require('./runtime');
const { createDnaLifecycleBridge } = require('./dna-lifecycle-bridge');
const { renderNotice, renderNotStarted, renderPlanNotice, renderAutoApproval, renderActionNotice, renderMaintenanceNotice, renderRegistryResult } =
  require('./notice');
const { createMaintenance } = require('./maintenance');
const { runOpenCode } = require('./opencode');
const { buildInvestigationTask, parseVerdict, investigatorConfig } = require('./investigator');
const { createActions } = require('./actions');
const { createReviewer } = require('./reviewer');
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

const sourceRef = source =>
  crypto.createHash('sha256').update(source.sessionKey + '\n' + source.messageId).digest('hex');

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
  opencode = {}, runAgent = runOpenCode, facts = collectFacts, homeDir = os.homedir(), pluginDir, probe,
  storeDir = () => { const root = bridge.workspaceRoot?.(); return root ? path.join(root, 'state', 'dna-light') : null; },
  // Opt-in: plans get Claude's advice only when the plugin config has a `reviewer` section.
  review = isRecord(api.pluginConfig?.reviewer) && api.pluginConfig.reviewer.enabled !== false
    ? createReviewer({ ...api.pluginConfig.reviewer, homeDir }) : null,
  actions = createActions({ agentId, now, homeDir, opencode, runOpenCode: runAgent, storeDir, review,
    decide: Boolean(review) && api.pluginConfig?.reviewer?.decide === true }),
  maintenance = createMaintenance({ agentId, now, homeDir, opencode, runOpenCode: runAgent, storeDir, actions, pluginDir,
    probe }),
  setTimer = setTimeout,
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
    const marked = isIncidentMessage(content);
    if (!marked && (content.trimStart().startsWith('/') || !mentionsIncident(content))) return;
    const source = sourceFrom(event, context, agentId);
    if (!source || !ownerAllowed(api, source)) return;

    const key = source.sessionKey + '\n' + source.messageId;
    if (seen.has(key)) return;
    // An answer to a rejected plan may mention the incident; it is feedback, not a report.
    if (!marked && actions.awaitingFeedback()) return;
    remember(key);
    if (!marked) {
      reportNotStarted(source, 'marker-not-first');
      return;
    }

    prunePending();
    const item = { content, source, receivedAt: now(), settled: false };
    const queue = pending.get(source.sessionKey) ?? [];
    queue.push(item);
    pending.set(source.sessionKey, queue);
    // The item stays pending: a turn that completes later still starts the investigation.
    item.timer = setTimer(() => { if (!item.settled) reportNotStarted(source, 'turn-not-finished'); }, PENDING_TTL_MS);
    item.timer?.unref?.();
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
  const postNotice = async (generation, text, data, idempotencyKey, presentation) => {
    let outcome;
    try {
      const post = api.runtime?.system?.postSessionNotice;
      if (!generation || typeof post !== 'function') {
        outcome = { status: 'failed', stage: 'capture' };
      } else {
        const posted = await post({
          generation, notice: { type: data.type, text, data, ...(presentation ? { presentation } : {}) },
          idempotencyKey, deliver: {},
        });
        outcome = { status: posted?.status ?? 'failed', delivered: posted?.delivered === true,
          reason: posted?.reason ?? posted?.stage ?? null };
      }
    } catch {
      outcome = { status: 'failed', stage: 'post' };
    }
    api.logger?.info?.('dna-light incident notice: ' + JSON.stringify(outcome));
  };

  /** An incident that did not start must not look like one being investigated. */
  const reportNotStarted = (source, reason) => {
    api.logger?.info?.('dna-light incident not started: ' + JSON.stringify({ reason, messageId: source.messageId }));
    inBackground(captureGeneration(source.sessionKey).then(generation =>
      postNotice(generation, renderNotStarted(reason), { type: 'incident-not-started', reason },
        'dna-light:not-started:' + reason + ':' + sourceRef(source))));
  };

  const notifyOwner = async (generation, result, ref) => {
    const text = renderNotice(result);
    if (!text) return;
    await postNotice(generation, text, {
      type: 'incident-result', ok: result.ok === true, stage: result.stage ?? null, reason: result.reason ?? null,
      verdict: result.verdict?.verdict ?? null, status: result.activation?.status ?? null,
      proposalId: result.activation?.proposalId ?? null, actionId: result.action?.id ?? null,
    }, 'dna-light:' + ref);
  };

  const postPlan = async (generation, plan, verdict) => {
    const { text, presentation } = renderPlanNotice({ plan, verdict });
    await postNotice(generation, text, { type: 'remedy-plan', id: plan.id, kind: plan.kind, revision: plan.revisions.length },
      'dna-light:plan:' + plan.id + ':' + plan.revisions.length, presentation);
  };

  const logPlan = (id, planned) => api.logger?.info?.('dna-light plan: ' + JSON.stringify({ id, ok: planned.ok,
    status: planned.plan?.status ?? null, reason: planned.reason ?? null,
    review: planned.plan?.review?.failure ?? planned.plan?.review?.advice ?? null, risky: planned.plan?.review?.risky ?? null }));

  const applyPlan = async (generation, id, kind, by, run = actions.approve(id, by)) => {
    const result = await run;
    api.logger?.info?.('dna-light action run: ' + JSON.stringify({
      id, kind, by, ok: result.ok, status: result.plan?.status ?? null, reason: result.reason ?? result.plan?.reason ?? null,
    }));
    await postNotice(generation, renderActionNotice({ id, ...result }), {
      type: 'action-result', id, status: result.plan?.status ?? null,
    }, 'dna-light:action:' + id);
  };

  /**
   * Plan, then act on the review: a safe approved plan is applied, a rejected one is planned
   * again, everything else goes to the owner with buttons. At most three plans.
   */
  const planAndSettle = async (generation, id, verdict) => {
    for (;;) {
      const planned = await actions.plan(id).catch(() => ({ ok: false, reason: 'plan-failed' }));
      logPlan(id, planned);
      if (!planned.ok || !planned.plan?.current) return { ok: false, reason: planned.reason ?? 'plan-failed' };
      const next = actions.decision(planned.plan);
      if (next === 'replan' && actions.decline(id).ok) continue;
      // Another change is running: let the owner start this one later.
      if (next === 'approve' && !actions.lock.busy()) {
        // Started before the notice, so nothing can take the lock in between.
        const run = actions.approve(id, 'claude');
        await postNotice(generation, renderAutoApproval({ plan: planned.plan, verdict }), { type: 'remedy-auto-approved', id },
          'dna-light:auto:' + id);
        await applyPlan(generation, id, planned.plan.kind, 'claude', run);
      } else await postPlan(generation, planned.plan, verdict);
      return { ok: true };
    }
  };

  const planSession = plan => typeof plan?.sessionKey === 'string' && plan.sessionKey.startsWith('agent:' + agentId + ':')
    ? plan.sessionKey : 'agent:' + agentId + ':main';

  const inBackground = task => {
    background.add(task);
    task.finally(() => background.delete(task));
  };

  const processIncident = async (item, runtimeLog) => {
    const { source, content } = item;
    const logRef = 'turn:' + source.sessionKey + ':' + source.messageId;
    const ref = sourceRef(source);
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
      proposeAction: async verdict => actions.propose({ verdict, ref, sessionKey: source.sessionKey }),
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
      actionId: result.action?.id ?? null,
      status: activation.status ?? null,
      incidentId: activation.incidentId ?? null,
      proposalId: activation.proposalId ?? null,
      sessionKey: source.sessionKey,
      messageId: source.messageId,
    }));
    if (result.stage === 'action-proposed') {
      // Violations and defects go straight to a remedy plan, decided by the reviewer or the owner.
      const settled = await planAndSettle(generation, result.action.id, result.verdict);
      if (settled.ok) return result;
      result.planReason = settled.reason;
    }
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
    if (index < 0) {
      api.logger?.info?.('dna-light incident waiting: message not found in the completed turn');
      return;
    }

    const [item] = queue.splice(index, 1);
    item.settled = true;
    clearTimeout(item.timer);
    if (queue.length) pending.set(sessionKey, queue);
    else pending.delete(sessionKey);

    const turnIndex = matchingUserMessageIndex(event.messages, item.content);
    const runtimeLog = boundedTurnLog(event.messages, turnIndex);
    if (!runtimeLog) {
      api.logger?.info?.('dna-light incident skipped: no runtime context in the completed turn');
      reportNotStarted(item.source, 'runtime-log-unavailable');
      return;
    }

    const task = processIncident(item, runtimeLog).catch(() => {
      api.logger?.warn?.('dna-light incident processing failed safely');
    });
    background.add(task);
    task.finally(() => background.delete(task));
  };

  const ownerSender = (channelId, senderId) => typeof channelId === 'string' && typeof senderId === 'string' &&
    ownerAllowed(api, { channelId, senderId });

  /** Keep / Undo / Redo / Forget under a daily-check notice. */
  const onRegistryButton = async (ctx, op, id) => {
    const item = maintenance.get(id);
    const allowed = { keep: ['active', 'pending'], undo: ['active', 'pending', 'lost'], redo: ['lost'],
      drop: ['lost', 'pending'] }[op];
    await Promise.resolve(ctx.respond?.clearButtons?.()).catch(() => {});
    if (!item || !allowed.includes(item.status)) {
      await ctx.respond?.reply?.({ text: renderRegistryResult({ op, id, result: { ok: false, item, reason: 'not-waiting' } }) });
      return { handled: true };
    }
    api.logger?.info?.('dna-light registry decision: ' + JSON.stringify({ id, op }));
    if (op === 'keep' || op === 'drop') {
      const result = op === 'keep' ? maintenance.keep(id) : maintenance.forget(id);
      await ctx.respond?.reply?.({ text: renderRegistryResult({ op, id, result }) });
      return { handled: true };
    }
    await ctx.respond?.reply?.({ text: op === 'undo' ? '↩️ Откатываю, отчёт пришлю сюда.' : '🔁 Возвращаю, отчёт пришлю сюда.' });
    const generation = await captureGeneration(planSession(item));
    inBackground((op === 'undo' ? maintenance.undo(id) : maintenance.redo(id)).then(async result => {
      api.logger?.info?.('dna-light registry run: ' + JSON.stringify({ id, op, ok: result.ok, done: result.done ?? null,
        status: result.item?.status ?? null, reason: result.reason ?? null }));
      await postNotice(generation, renderRegistryResult({ op, id, result }), { type: 'registry-result', id, op },
        'dna-light:' + op + ':' + id + ':' + now());
    }).catch(() => api.logger?.warn?.('dna-light registry run failed safely')));
    return { handled: true };
  };

  /** Buttons under DNA notices (Telegram interactive handler). */
  const onButton = async ctx => {
    const pattern = /^(?:dnalight:)?(ok|no|keep|undo|redo|drop):([a-f0-9]{8})$/;
    const data = String(ctx?.callback?.data ?? '');
    const match = pattern.exec(String(ctx?.callback?.payload ?? '')) ??
      (data.startsWith('dnalight:') ? pattern.exec(data) : null);
    if (!match) return { handled: false };
    if (ctx.isGroup || ctx.auth?.isAuthorizedSender !== true || !ownerSender('telegram', ctx.senderId)) {
      return { handled: true };
    }
    const [, decision, id] = match;
    if (!['ok', 'no'].includes(decision)) return onRegistryButton(ctx, decision, id);
    const plan = actions.get(id);
    if (!plan || plan.status !== 'awaiting-owner') {
      await Promise.resolve(ctx.respond?.clearButtons?.()).catch(() => {});
      await ctx.respond?.reply?.({ text: 'ℹ️ Этот план уже не ждёт решения' + (plan ? ' (' + plan.status + ').' : '.') });
      return { handled: true };
    }
    await Promise.resolve(ctx.respond?.clearButtons?.()).catch(() => {});
    const generation = await captureGeneration(planSession(plan));
    if (decision === 'no') {
      actions.reject(id);
      api.logger?.info?.('dna-light plan rejected: ' + JSON.stringify({ id }));
      await ctx.respond?.reply?.({ text: '❌ Отклонено. Что не так и что делать дальше? Напишите одним сообщением ' +
        'в течение 30 минут. ' + (plan.review?.objections ? 'Чтобы передать замечания Claude, напишите «согласен». ' : '') +
        'Чтобы просто закрыть инцидент, напишите «отмена».' });
      return { handled: true };
    }
    await ctx.respond?.reply?.({ text: '🚀 Одобрено. Выполняю, отчёт пришлю сюда.' });
    inBackground(applyPlan(generation, id, plan.kind, 'owner')
      .catch(() => api.logger?.warn?.('dna-light action failed safely')));
    return { handled: true };
  };

  /** After a rejection, the owner's next direct message is the feedback; the agent never sees it. */
  const onBeforeDispatch = (event, ctx) => {
    const waiting = actions.awaitingFeedback();
    if (!waiting) return undefined;
    const channelId = ctx?.channelId ?? event?.channel;
    const senderId = ctx?.senderId ?? event?.senderId;
    const content = typeof event?.content === 'string' ? event.content.trim() : '';
    if (event?.isGroup || !ownerSender(channelId, senderId) || !content || content.startsWith('/') ||
        isIncidentMessage(content)) return undefined;
    const next = actions.feedback(waiting.id, content);
    api.logger?.info?.('dna-light plan feedback: ' + JSON.stringify({ id: waiting.id, status: next.plan?.status ?? null }));
    if (!next.replan) {
      return { handled: true, text: next.plan?.reason === 'revisions-exhausted'
        ? '🔒 Три плана отклонены — закрываю инцидент без изменений.'
        : '🔒 Инцидент закрыт без изменений.' };
    }
    inBackground((async () => {
      const generation = await captureGeneration(planSession(next.plan));
      const settled = await planAndSettle(generation, waiting.id);
      if (!settled.ok) await postNotice(generation, '⚠️ DNA: новый план не получился — ' + settled.reason +
        '. Ничего не менял.', { type: 'remedy-plan-failed', id: waiting.id }, 'dna-light:plan-failed:' + waiting.id);
    })().catch(() => api.logger?.warn?.('dna-light replan failed safely')));
    return { handled: true, text: '📝 Принял. Готовлю новый план, пришлю на одобрение.' };
  };

  /** Hourly from the host scheduler: daily live check and weekly cleanup; the owner hears what changed. */
  let ticking = null;
  const maintenanceTick = () => {
    ticking ??= (async () => {
      const events = await maintenance.tick();
      api.logger?.info?.('dna-light maintenance: ' + JSON.stringify(events.map(event =>
        ({ type: event.type, id: event.item?.id ?? null, count: event.count ?? null }))));
      for (const event of events) {
        const { text, presentation } = renderMaintenanceNotice(event);
        if (!text) continue;
        const generation = await captureGeneration(planSession(event.item));
        await postNotice(generation, text, { type: 'maintenance-' + event.type, id: event.item?.id ?? null },
          'dna-light:maintenance:' + event.type + ':' + (event.item?.id ?? '') + ':' +
            new Date(now()).toISOString().slice(0, 10), presentation);
      }
    })().catch(() => api.logger?.warn?.('dna-light maintenance failed safely')).finally(() => { ticking = null; });
    return ticking;
  };

  return {
    maintenanceTick,
    onMessageReceived,
    onAgentEnd,
    onButton,
    onBeforeDispatch,
    waitForBackground: () => Promise.all([...background]),
  };
}

module.exports = { createOpenClawAdapter };
