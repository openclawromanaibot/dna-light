'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runIncident } = require('../src/runtime');

const rule = { skill: 'brief-communication', instruction: 'Answer in three lines.', recurrenceOf: '' };
const verdicts = {
  'missing-rule': { verdict: 'missing-rule', summary: 's', cause: 'c', facts: [], rule, violated: null, ruleError: null },
  'rule-violated': { verdict: 'rule-violated', summary: 's', cause: 'c', facts: [], rule: null,
    violated: { file: 'AGENTS.md', quote: 'q'.repeat(20) }, ruleError: null },
  defect: { verdict: 'defect', summary: 's', cause: 'c', facts: [], rule: null, violated: null, ruleError: null },
};

const makeHost = (overrides = {}) => {
  const calls = [];
  const host = {
    authenticateOwner: async () => { calls.push('auth'); return { ok: true, logRef: 'turn:1' }; },
    preflightL2: async () => { calls.push('preflight'); return { ok: true, context: { targets: [], earlier: [] } }; },
    readRuntimeLog: async () => { calls.push('log'); return 'turn log'; },
    investigate: async () => { calls.push('investigate'); return { ok: true, value: verdicts['missing-rule'] }; },
    applyL2: async () => { calls.push('apply'); return { ok: true, status: 'recorded-awaiting-recurrence' }; },
    proposeAction: async verdict => { calls.push('action'); return { ok: true, id: 'abcd1234', kind: verdict.verdict === 'defect' ? 'fix' : 'enforce' }; },
    ...overrides,
  };
  return { host, calls };
};
const event = { content: 'incident: wrong report' };

test('missing rule: investigated, then handed to the DNA lifecycle', async () => {
  const { host, calls } = makeHost();
  const result = await runIncident({ event, host });
  assert.deepEqual(calls, ['auth', 'preflight', 'log', 'investigate', 'apply']);
  assert.equal(result.stage, 'completed');
  assert.equal(result.activation.status, 'recorded-awaiting-recurrence');
});

test('violated rule: an enforcement plan is proposed, no rule is written', async () => {
  const { host, calls } = makeHost({ investigate: async () => ({ ok: true, value: verdicts['rule-violated'] }) });
  const result = await runIncident({ event, host });
  assert.equal(result.stage, 'action-proposed');
  assert.deepEqual(result.action, { id: 'abcd1234', kind: 'enforce' });
  assert.ok(!calls.includes('apply'));
});

test('defect: a fix plan is proposed, no rule is written', async () => {
  const { host, calls } = makeHost({ investigate: async () => ({ ok: true, value: verdicts.defect }) });
  const result = await runIncident({ event, host });
  assert.equal(result.stage, 'action-proposed');
  assert.deepEqual(result.action, { id: 'abcd1234', kind: 'fix' });
  assert.ok(!calls.includes('apply'));
});

test('unclear: reported only', async () => {
  const { host, calls } = makeHost({ investigate: async () => ({ ok: true, value: { ...verdicts.defect, verdict: 'unclear' } }) });
  const result = await runIncident({ event, host });
  assert.equal(result.stage, 'reported');
  assert.ok(!calls.includes('apply') && !calls.includes('action'));
});

test('no investigation without a marker, an owner or the DNA lifecycle', async () => {
  let { host, calls } = makeHost();
  assert.equal((await runIncident({ event: { content: 'hello' }, host })).stage, 'detection');
  assert.deepEqual(calls, []);

  ({ host, calls } = makeHost({ authenticateOwner: async () => ({ ok: false }) }));
  assert.equal((await runIncident({ event, host })).stage, 'authentication');
  assert.deepEqual(calls, []);

  ({ host, calls } = makeHost({ preflightL2: async () => ({ ok: false, reason: 'dna-lifecycle-unavailable' }) }));
  const refused = await runIncident({ event, host });
  assert.deepEqual([refused.stage, refused.reason], ['activation-preflight', 'dna-lifecycle-unavailable']);
  assert.deepEqual(calls, ['auth']);
});

test('investigation failures and rule refusals are surfaced, never written around', async () => {
  let { host, calls } = makeHost({ investigate: async () => ({ ok: false, reason: 'opencode-timeout' }) });
  assert.deepEqual(Object.values(await runIncident({ event, host })).slice(0, 3), [false, 'investigation', 'opencode-timeout']);
  assert.ok(!calls.includes('apply'));

  ({ host, calls } = makeHost({ investigate: async () => { throw new Error('boom'); } }));
  assert.equal((await runIncident({ event, host })).reason, 'investigation-failed');

  ({ host, calls } = makeHost({ investigate: async () => ({ ok: true,
    value: { ...verdicts['missing-rule'], rule: null, ruleError: 'skill-not-authorized' } }) }));
  const noRule = await runIncident({ event, host });
  assert.deepEqual([noRule.stage, noRule.reason], ['analysis', 'skill-not-authorized']);
  assert.ok(!calls.includes('apply'));

  ({ host } = makeHost({ applyL2: async () => ({ ok: false, reason: 'input-rejected', recurrenceOf: 'owner-1' }) }));
  const refused = await runIncident({ event, host });
  assert.deepEqual([refused.stage, refused.reason, refused.activation.recurrenceOf], ['activation', 'input-rejected', 'owner-1']);
});
