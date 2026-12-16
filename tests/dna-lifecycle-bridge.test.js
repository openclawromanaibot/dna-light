'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDnaLifecycleBridge, appendRule } = require('../src/dna-lifecycle-bridge');

const SKILL = '---\nname: brief-communication\ndescription: "short replies"\n---\n\n# Brief\n\n## Steps\n1. Be brief.\n';

const setup = (overrides = {}) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-bridge-')));
  const root = path.join(base, 'ws');
  const plugin = path.join(base, 'dna-evolution-review');
  fs.mkdirSync(path.join(root, 'skills', 'brief-communication'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state', 'dna-evolution-proposals'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', 'brief-communication', 'SKILL.md'), SKILL);
  fs.mkdirSync(plugin);
  fs.writeFileSync(path.join(plugin, 'openclaw.plugin.json'), JSON.stringify({ id: 'dna-evolution-review' }));
  const calls = { proposals: [], accepts: 0, guard: 0 };
  const lifecycle = {
    parseAutoHandoffPolicy: value => value?.enabled ? { ok: true, enabled: true, maxProviderCallsPerDay: 10 } : { ok: true, enabled: false },
    projectDnaIdentity: () => ({ agents: { entries: { claw: { workspace: root } } }, reviewerAgentId: 'dna-reviewer' }),
    createProviderCallGuard: () => () => { calls.guard += 1; return overrides.budget !== false; },
    getProposal: () => ({ ok: false, reason: 'not-found' }),
    readL2SkillBaseSha256: () => ({ ok: true, sha256: require('node:crypto').createHash('sha256').update(SKILL).digest('hex') }),
    readSnapshotAtSha: async () => ({}),
    buildSourceManifest: () => ({ version: 1 }),
    defaultLocalSources: () => [],
    createComplete: () => async () => ({ text: '{}' }),
    resolveL2WorkspaceAgentId: () => 'claw',
    parseCompletion: () => ({ ok: true, value: {} }),
    pickReviewFields: () => ({ ok: true, value: {} }),
    createPinnedProposalV2: async options => {
      const request = JSON.parse(fs.readFileSync(options.requestFile, 'utf8'));
      calls.proposals.push(request);
      return overrides.proposal ?? { ok: true, value: { status: 'created' } };
    },
    autoAcceptReviewedL2SkillProposal: () => {
      calls.accepts += 1;
      return overrides.accept ?? { ok: true, status: 'auto-accepted', activation: { ok: true, status: 'activated' } };
    },
  };
  const live = {
    l0Sha: 'a'.repeat(40), reviewerAgentId: 'dna-reviewer', architectAgentId: 'dna-architect',
    identityBinding: { agentId: 'claw', runtimeAgentId: 'main', workspace: root },
    autoHandoffPolicy: { enabled: true },
    ownerIncidentAdvisory: { enabled: true, agentId: 'claw' },
    l2ActivationGrants: [{ grantId: 'g', enabled: true, agentId: 'claw', workspace: root, skillSlugs: ['brief-communication'] }],
    ...overrides.live,
  };
  const api = { runtime: { config: { current: () => ({ plugins: { load: { paths: [plugin] },
    entries: { 'dna-evolution-review': { config: live } } } }) } } };
  const bridge = createDnaLifecycleBridge({ api, agentId: 'main', env: { OPENCLAW_WORKSPACE: root }, load: () => lifecycle });
  return { bridge, calls, root };
};

const ref = n => String(n).repeat(64).slice(0, 64);
const analysis = recurrenceOf => ({ skill: 'brief-communication', instruction: 'Restate the format in one line.', recurrenceOf });
const apply = (bridge, n, recurrenceOf = '') =>
  bridge.apply({ analysis: analysis(recurrenceOf), ref: ref(n), evidence: 'e' + n, ownerStillAllowed: () => true });

test('preflight offers granted skills and refuses when authorization inputs are missing', async () => {
  const ready = await setup().bridge.preflight({ ref: ref(1) });
  assert.equal(ready.ok, true);
  assert.deepEqual(ready.context.targets, [{ slug: 'brief-communication', description: 'short replies' }]);
  // The host's own owner-incident advisory may be off: DNA Light answers the marker alone.
  assert.equal((await setup({ live: { ownerIncidentAdvisory: { enabled: false, agentId: 'claw' } } })
    .bridge.preflight({ ref: ref(1) })).ok, true);
  for (const [live, reason] of [
    [{ l2ActivationGrants: [] }, 'no-granted-l2-skill'],
    [{ autoHandoffPolicy: { enabled: false } }, 'standing-policy-not-enabled'],
    [{ identityBinding: { agentId: 'claw', runtimeAgentId: 'other', workspace: '/x' } }, 'dna-identity-binding-mismatch'],
  ]) {
    assert.equal((await setup({ live }).bridge.preflight({ ref: ref(1) })).reason, reason);
  }
});

test('records a first incident and implements only a confirmed recurrence with two incidents', async () => {
  const { bridge, calls } = setup();
  const first = await apply(bridge, 1);
  assert.equal(first.status, 'recorded-awaiting-recurrence');
  assert.equal(calls.proposals.length, 0);

  const ready = await bridge.preflight({ ref: ref(2) });
  assert.equal(ready.context.earlier.length, 1);
  const second = await apply(bridge, 2, first.incidentId);
  assert.equal(second.ok, true);
  assert.equal(second.status, 'activated');
  assert.equal(calls.proposals.length, 1);
  assert.equal(calls.proposals[0].proposalBase.incidentIds.length, 2);
  assert.equal(calls.proposals[0].l2SkillCandidate.slug, 'brief-communication');
  assert.match(calls.proposals[0].l2SkillCandidate.candidateBytes, /## Incident rules\n- Restate the format in one line\./);
  assert.equal(calls.accepts, 1);

  // Settled incidents leave the earlier list and are not re-implemented.
  assert.equal((await bridge.preflight({ ref: ref(3) })).context.earlier.length, 0);
  assert.equal((await apply(bridge, 2, first.incidentId)).reason, 'incident-already-handled');
  assert.equal(calls.proposals.length, 1);
});

test('a fabricated recurrence reference is never implemented', async () => {
  const { bridge, calls } = setup();
  const result = await apply(bridge, 1, 'owner-made-up');
  assert.equal(result.status, 'recorded-awaiting-recurrence');
  assert.equal(calls.proposals.length, 0);
});

test('keeps a transient lifecycle failure retryable and surfaces refusals', async () => {
  const retry = setup({ proposal: { ok: false, reasonCode: 'model-unavailable' } });
  const first = await apply(retry.bridge, 1);
  const failed = await apply(retry.bridge, 2, first.incidentId);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'model-unavailable');
  assert.equal((await retry.bridge.preflight({ ref: ref(3) })).context.earlier.length, 2);

  const awaiting = setup({ accept: { ok: true, status: 'awaiting-explicit-owner-acceptance' } });
  const a = await apply(awaiting.bridge, 1);
  const b = await apply(awaiting.bridge, 2, a.incidentId);
  assert.equal(b.ok, false);
  assert.equal(b.reason, 'awaiting-explicit-owner-acceptance');
});

test('refuses when the owner was revoked and gates model calls on the shared budget', async () => {
  const { bridge } = setup();
  const result = await bridge.apply({ analysis: analysis(''), ref: ref(1), evidence: 'e', ownerStillAllowed: () => false });
  assert.equal(result.reason, 'owner-authentication-revoked');
  assert.equal(bridge.beforeProviderCall(), true);
  assert.equal(setup({ budget: false }).bridge.beforeProviderCall(), false);
});

test('appends rules inside the incident-rules section', () => {
  const once = appendRule(SKILL, 'Rule one.');
  assert.match(once, /## Steps\n1\. Be brief\.\n\n## Incident rules\n- Rule one\.\n$/);
  const withNext = appendRule(once.replace(/\n$/, '\n\n## Later\ntext\n'), 'Rule two.');
  assert.match(withNext, /## Incident rules\n- Rule one\.\n- Rule two\.\n\n## Later\ntext\n$/);
});
