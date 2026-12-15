'use strict';

const { analyzeIncident, isIncidentMessage } = require('./incident');

/**
 * Run one incident through host-provided capabilities.
 * The host owns authentication, log lookup, model credentials and L2 authorization.
 * This module never reads or writes files and never grants execution authority.
 *
 * @param {{event:unknown,host:{authenticateOwner:(event:unknown)=>Promise<unknown>|unknown,
 *   readRuntimeLog:(source:unknown)=>Promise<unknown>|unknown,
 *   complete:(request:unknown)=>Promise<unknown>,
 *   preflightL2?:(identity:unknown)=>Promise<unknown>|unknown,
 *   applyL2:(analysis:unknown,identity:unknown)=>Promise<unknown>|unknown}}} input
 */
async function runIncident(input) {
  const event = input?.event;
  const host = input?.host;

  if (!event || typeof event !== 'object' || !host ||
      typeof host.authenticateOwner !== 'function' ||
      typeof host.readRuntimeLog !== 'function' ||
      typeof host.complete !== 'function' ||
      typeof host.applyL2 !== 'function') {
    return { ok: false, stage: 'preflight', reason: 'invalid-host-adapter' };
  }

  const message = typeof event.content === 'string' ? event.content : '';
  if (!isIncidentMessage(message)) {
    return { ok: false, stage: 'detection', reason: 'incident-marker-missing' };
  }

  let identity;
  try {
    identity = await host.authenticateOwner(event);
  } catch {
    return { ok: false, stage: 'authentication', reason: 'owner-authentication-failed' };
  }
  if (!identity || typeof identity !== 'object' || identity.ok !== true || !identity.logRef) {
    return { ok: false, stage: 'authentication', reason: 'owner-authentication-refused' };
  }

  // Optional host preflight: when the authorized L2 lifecycle cannot accept an
  // instruction, stop before reading logs or spending a model call. A ready
  // host may return the authorized targets and earlier incidents as context.
  let context;
  if (host.preflightL2 !== undefined) {
    let ready;
    try {
      ready = typeof host.preflightL2 === 'function' ? await host.preflightL2(identity) : null;
    } catch {
      ready = null;
    }
    if (!ready || typeof ready !== 'object' || ready.ok !== true) {
      const reason = ready && typeof ready.reason === 'string' && /^[a-z0-9-]{1,80}$/.test(ready.reason)
        ? ready.reason : 'host-executor-unavailable';
      return { ok: false, stage: 'activation-preflight', reason };
    }
    context = ready.context;
  }

  let log;
  try {
    log = await host.readRuntimeLog(identity.logRef);
  } catch {
    return { ok: false, stage: 'log', reason: 'runtime-log-unavailable' };
  }
  if (typeof log !== 'string' || !log.trim()) {
    return { ok: false, stage: 'log', reason: 'runtime-log-unavailable' };
  }

  const analysis = await analyzeIncident({ complete: host.complete, message, log, context });
  if (!analysis.ok) return { ...analysis, stage: 'analysis' };

  try {
    const activation = await host.applyL2(analysis.value, identity);
    if (!activation || typeof activation !== 'object' || activation.ok !== true) {
      const reason = activation && typeof activation.reason === 'string' &&
        /^[a-z0-9-]{1,80}$/.test(activation.reason) ? activation.reason : 'host-executor-refused';
      return { ok: false, stage: 'activation', reason, analysis: analysis.value,
        ...(activation && typeof activation === 'object' ? { activation } : {}) };
    }
    return { ok: true, stage: 'completed', instruction: analysis.value, activation };
  } catch {
    return { ok: false, stage: 'activation', reason: 'host-executor-failed', analysis: analysis.value };
  }
}

module.exports = { runIncident };
