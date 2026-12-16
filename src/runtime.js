'use strict';

const { isIncidentMessage } = require('./incident');

const REASON = /^[a-z0-9-]{1,80}$/;
const reasonOf = (value, fallback) =>
  value && typeof value === 'object' && typeof value.reason === 'string' && REASON.test(value.reason)
    ? value.reason : fallback;

/**
 * One owner incident: detect -> authenticate -> investigate -> route.
 *   missing-rule  -> the rule goes to the DNA L2 lifecycle (recorded; implemented on recurrence)
 *   rule-violated -> an enforcement plan (host guardrail) awaits the owner's confirmation
 *   defect        -> a fix plan awaits the owner's confirmation
 *   unclear       -> reported to the owner
 * The host owns authentication, evidence access, the investigator and every write.
 *
 * @param {{event:unknown,host:{authenticateOwner:Function, readRuntimeLog:Function,
 *   preflightL2:Function, investigate:Function, applyL2:Function, proposeAction:Function}}} input
 */
async function runIncident(input) {
  const event = input?.event;
  const host = input?.host;
  if (!event || typeof event !== 'object' || !host ||
      ['authenticateOwner', 'readRuntimeLog', 'preflightL2', 'investigate', 'applyL2', 'proposeAction']
        .some(name => typeof host[name] !== 'function')) {
    return { ok: false, stage: 'preflight', reason: 'invalid-host-adapter' };
  }

  const message = typeof event.content === 'string' ? event.content : '';
  if (!isIncidentMessage(message)) return { ok: false, stage: 'detection', reason: 'incident-marker-missing' };

  let identity;
  try {
    identity = await host.authenticateOwner(event);
  } catch {
    identity = null;
  }
  if (!identity || typeof identity !== 'object' || identity.ok !== true || !identity.logRef) {
    return { ok: false, stage: 'authentication', reason: 'owner-authentication-refused' };
  }

  // The DNA lifecycle must be available before any model work is spent.
  let ready;
  try {
    ready = await host.preflightL2(identity);
  } catch {
    ready = null;
  }
  if (!ready || ready.ok !== true) {
    return { ok: false, stage: 'activation-preflight', reason: reasonOf(ready, 'host-executor-unavailable') };
  }

  let log;
  try {
    log = await host.readRuntimeLog(identity.logRef);
  } catch {
    log = null;
  }
  if (typeof log !== 'string' || !log.trim()) return { ok: false, stage: 'log', reason: 'runtime-log-unavailable' };

  let investigation;
  try {
    investigation = await host.investigate({ message, log, context: ready.context });
  } catch {
    investigation = null;
  }
  if (!investigation || investigation.ok !== true) {
    return { ok: false, stage: 'investigation', reason: reasonOf(investigation, 'investigation-failed') };
  }
  const verdict = investigation.value;

  if (verdict.verdict === 'rule-violated' || verdict.verdict === 'defect') {
    let plan;
    try {
      plan = await host.proposeAction(verdict);
    } catch {
      plan = null;
    }
    if (!plan || plan.ok !== true) {
      return { ok: false, stage: 'action', reason: reasonOf(plan, 'action-store-unavailable'), verdict };
    }
    return { ok: true, stage: 'action-proposed', verdict, action: { id: plan.id, kind: plan.kind } };
  }

  if (verdict.verdict === 'missing-rule') {
    if (!verdict.rule) return { ok: false, stage: 'analysis', reason: verdict.ruleError || 'no-applicable-skill', verdict };
    let activation;
    try {
      activation = await host.applyL2(verdict.rule, identity);
    } catch {
      activation = null;
    }
    if (!activation || activation.ok !== true) {
      return { ok: false, stage: 'activation', reason: reasonOf(activation, 'host-executor-refused'), verdict,
        ...(activation && typeof activation === 'object' ? { activation } : {}) };
    }
    return { ok: true, stage: 'completed', verdict, activation };
  }

  return { ok: true, stage: 'reported', verdict };
}

module.exports = { runIncident };
