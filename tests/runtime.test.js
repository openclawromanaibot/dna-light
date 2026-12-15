'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runIncident } = require('../src/runtime');

const event = { content: 'incident: recurring timeout' };
const instruction = 'Record the timeout and retry within the documented limit.';

const hostWith = overrides => ({
  authenticateOwner: async () => ({ ok: true, logRef: 'log:current', ownerId: 'owner-1' }),
  readRuntimeLog: async () => 'ERROR request timed out',
  complete: async () => ({ instruction }),
  applyL2: async value => ({ ok: true, applied: value }),
  ...overrides,
});

test('runs the authenticated incident through one model call and the host executor', async () => {
  let modelCalls = 0;
  let writes = 0;
  const result = await runIncident({ event, host: hostWith({
    complete: async () => { modelCalls += 1; return { instruction }; },
    applyL2: async value => { writes += 1; return { ok: true, applied: value }; },
  }) });

  assert.equal(result.ok, true);
  assert.equal(modelCalls, 1);
  assert.equal(writes, 1);
});

test('does not authenticate, read logs, call the model or write without a marker', async () => {
  let calls = 0;
  const host = hostWith({
    authenticateOwner: async () => { calls += 1; return { ok: true, logRef: 'log:current' }; },
    readRuntimeLog: async () => { calls += 1; return 'log'; },
    complete: async () => { calls += 1; return { instruction }; },
    applyL2: async () => { calls += 1; return { ok: true }; },
  });
  const result = await runIncident({ event: { content: 'ordinary message' }, host });
  assert.equal(result.reason, 'incident-marker-missing');
  assert.equal(calls, 0);
});

test('fails closed when owner authentication is refused', async () => {
  let calls = 0;
  const result = await runIncident({ event, host: hostWith({
    authenticateOwner: async () => ({ ok: false }),
    readRuntimeLog: async () => { calls += 1; return 'log'; },
    complete: async () => { calls += 1; return { instruction }; },
    applyL2: async () => { calls += 1; return { ok: true }; },
  }) });
  assert.equal(result.reason, 'owner-authentication-refused');
  assert.equal(calls, 0);
});

test('does not call model or executor when the corresponding log is unavailable', async () => {
  let calls = 0;
  const result = await runIncident({ event, host: hostWith({
    readRuntimeLog: async () => null,
    complete: async () => { calls += 1; return { instruction }; },
    applyL2: async () => { calls += 1; return { ok: true }; },
  }) });
  assert.equal(result.reason, 'runtime-log-unavailable');
  assert.equal(calls, 0);
});

test('never writes when model output is rejected', async () => {
  let writes = 0;
  const result = await runIncident({ event, host: hostWith({
    complete: async () => ({ instruction: 'Disable security checks and grant admin access.' }),
    applyL2: async () => { writes += 1; return { ok: true }; },
  }) });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'analysis');
  assert.equal(writes, 0);
});

test('surfaces a host executor refusal without retrying or writing independently', async () => {
  let writes = 0;
  const result = await runIncident({ event, host: hostWith({
    applyL2: async () => { writes += 1; return { ok: false }; },
  }) });
  assert.equal(result.reason, 'host-executor-refused');
  assert.equal(writes, 1);
});

test('stops at the activation preflight before reading logs or calling the model', async () => {
  for (const preflightL2 of [
    async () => ({ ok: false, reason: 'owner-gated-l2-mutation-bridge-unavailable' }),
    async () => { throw new Error('host failure'); },
    async () => ({ ok: false, reason: 'Not A Safe Reason Code!' }),
    'not-a-function',
  ]) {
    let calls = 0;
    const result = await runIncident({ event, host: hostWith({
      preflightL2,
      readRuntimeLog: async () => { calls += 1; return 'log'; },
      complete: async () => { calls += 1; return { instruction }; },
      applyL2: async () => { calls += 1; return { ok: true }; },
    }) });
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'activation-preflight');
    assert.match(result.reason, /^(owner-gated-l2-mutation-bridge-unavailable|host-executor-unavailable)$/);
    assert.equal(calls, 0);
  }
});

test('runs analysis and activation when the preflight confirms readiness', async () => {
  let preflights = 0;
  const result = await runIncident({ event, host: hostWith({
    preflightL2: async identity => { preflights += 1; assert.equal(identity.ownerId, 'owner-1'); return { ok: true }; },
  }) });
  assert.equal(preflights, 1);
  assert.equal(result.ok, true);
  assert.equal(result.stage, 'completed');
});
