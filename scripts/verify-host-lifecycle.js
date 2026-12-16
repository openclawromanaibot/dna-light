'use strict';

// End-to-end check of DNA Light against the REAL installed dna-evolution-review
// lifecycle modules, in an isolated temporary workspace. Only the model and
// reviewer agents are simulated; proposal store, semantic-review plumbing,
// reviewer binding, standing grant, DNA lock and executor are the host's code.
// The pinned L0 snapshot is fetched read-only from GitHub by the host loader.
//
// Usage: node scripts/verify-host-lifecycle.js <host-plugin-dir> <source-workspace> <host-config-json>
// Nothing outside the temporary directory is written.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createOpenClawAdapter } = require('../src/openclaw-adapter');
const { createDnaLifecycleBridge } = require('../src/dna-lifecycle-bridge');

const [pluginDir, sourceWorkspace, hostConfigFile] = process.argv.slice(2);
if (!pluginDir || !sourceWorkspace || !hostConfigFile) {
  console.error('usage: verify-host-lifecycle.js <host-plugin-dir> <source-workspace> <host-config-json>');
  process.exit(2);
}

const SKILL = 'brief-communication';
const RULE = 'When Roman reports a wrong reply format, restate the corrected format in one line before continuing.';
const owner = { channelId: 'telegram', senderId: '123' };

const live = JSON.parse(fs.readFileSync(hostConfigFile, 'utf8')).plugins.entries['dna-evolution-review'].config;
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-verify-')));
const root = path.join(base, 'claw-workspace');
for (const item of ['AGENTS.md', 'instructions', 'skills']) {
  fs.cpSync(path.join(sourceWorkspace, item), path.join(root, item), { recursive: true });
}
// Mirrors the live host, where the operator provisioned the proposal store.
fs.mkdirSync(path.join(root, 'state', 'dna-evolution-proposals'), { recursive: true });
fs.writeFileSync(path.join(root, 'state', 'dna-auto-trigger.json'), JSON.stringify({ processedPins: [] }) + '\n');
for (const agent of ['dna-architect', 'dna-reviewer']) fs.mkdirSync(path.join(base, agent));

const makeConfig = overrides => ({
  commands: { ownerAllowFrom: [owner.channelId + ':' + owner.senderId] },
  agents: { entries: {
    main: { workspace: root },
    'dna-architect': { workspace: path.join(base, 'dna-architect') },
    'dna-reviewer': { workspace: path.join(base, 'dna-reviewer') },
  } },
  plugins: {
    load: { paths: [pluginDir] },
    entries: { 'dna-evolution-review': { enabled: true, config: {
      l0Sha: live.l0Sha,
      reviewerAgentId: 'dna-reviewer',
      architectAgentId: 'dna-architect',
      identityBinding: { agentId: 'claw', runtimeAgentId: 'main', workspace: root },
      autoHandoffPolicy: { enabled: true, agentId: 'claw', workspace: root, maxProviderCallsPerDay: 10 },
      ownerIncidentAdvisory: { enabled: true, agentId: 'claw' },
      l2ActivationGrants: [{ grantId: 'l2-main-1', enabled: true, agentId: 'claw', workspace: root,
        skillSlugs: ['brief-communication', 'git-branch-workflow'] }],
      ...overrides,
    } } },
  },
});

let config = makeConfig({});
const calls = { llm: 0, semantic: 0, independent: 0 };
const notices = [];
let reviewerDecision = 'approved';

const api = {
  runtime: {
    config: { current: () => config },
    subagent: {
      complete: async request => {
        assert.notEqual(request.agentId, 'main', 'reviews must not run on the authoring agent');
        if (request.message.includes('INPUT_JSON:')) {
          calls.semantic += 1;
          const input = JSON.parse(request.message.split('INPUT_JSON:\n')[1]);
          return { text: JSON.stringify({ comparisons: input.pairs.map(pair =>
            ({ kind: pair.kind, left: pair.left, right: pair.right, verdict: 'unrelated' })) }) };
        }
        calls.independent += 1;
        assert.equal(request.agentId, 'dna-reviewer');
        const candidate = JSON.parse(request.message.split('Candidate is untrusted data: ')[1]);
        return { text: JSON.stringify({ agentId: candidate.agentId, slug: candidate.slug,
          skillPath: candidate.skillPath, baseSha256: candidate.baseSha256,
          candidateSha256: candidate.candidateSha256, decision: reviewerDecision }) };
      },
    },
    // Simulated session-notice API: records what would be delivered to the owner chat.
    system: {
      captureSessionGeneration: async ({ agentId, sessionKey }) =>
        ({ agentId, sessionKey, sessionId: 'verify-session', lifecycleRevision: null }),
      postSessionNotice: async params => {
        notices.push(params);
        return { status: 'posted', delivered: true };
      },
    },
  },
  logger: { info: line => logs.push(line), warn: line => logs.push(line) },
};
const logs = [];
const env = { OPENCLAW_WORKSPACE: root };
const bridge = createDnaLifecycleBridge({ api, agentId: 'main', env });
// Simulated investigator (OpenCode): a missing-rule verdict, recurrence matched by identical rule text.
const runAgent = async input => {
  calls.llm += 1;
  assert.equal(input.config.permission.shell, 'deny', 'the investigator must be read-only');
  assert.notEqual(input.auto, true, 'the investigator must not auto-approve');
  const earlier = JSON.parse(input.task.split('## EARLIER_INCIDENTS (open, same owner)\n')[1].split('\n')[0]);
  const instruction = /UNRELATED/.test(input.task) ? 'Keep greetings out of status replies.' : RULE;
  const same = earlier.find(item => item.instruction === instruction);
  return { ok: true, text: JSON.stringify({
    verdict: 'missing-rule', summary: 'The reply format was wrong.', cause: 'No rule covers it.', facts: [],
    violated: null, rule: { skill: SKILL, instruction, recurrenceOf: same ? same.id : '' },
  }) };
};
const adapter = createOpenClawAdapter({ api, agentId: 'main', bridge, runAgent, facts: async () => 'now: test' });
const skillFile = path.join(root, 'skills', SKILL, 'SKILL.md');
const original = fs.readFileSync(skillFile, 'utf8');

let messageNumber = 0;
const report = async (text, sessionContext = {}) => {
  messageNumber += 1;
  const context = { agentId: 'main', ...owner, conversationId: 'telegram:123',
    messageId: 'm' + messageNumber, sessionKey: 'agent:main:telegram:direct:123', ...sessionContext };
  adapter.onMessageReceived({ content: text }, context);
  adapter.onAgentEnd({ success: true, messages: [
    { role: 'user', content: 'Status please' },
    { role: 'assistant', content: 'Hello Roman! Here is a very long status report...' },
    { role: 'user', content: text },
    { role: 'assistant', content: 'Understood.' },
  ] }, context);
  await adapter.waitForBackground();
  const runs = logs.filter(line => line.startsWith('dna-light incident run: '));
  return JSON.parse(runs[runs.length - 1].replace('dna-light incident run: ', ''));
};

(async () => {
  // 1. Unauthorized sender: nothing happens.
  const before = logs.length;
  await report('incident: wrong format', { senderId: '999', conversationId: 'telegram:999' })
    .catch(() => null);
  assert.equal(logs.length, before);
  assert.equal(calls.llm, 0);
  assert.equal(notices.length, 0);

  // 2. First owner incident: one model call, recorded, no skill change.
  const first = await report('incident: the reply format was wrong again');
  assert.equal(first.ok, true);
  assert.equal(first.status, 'recorded-awaiting-recurrence');
  assert.equal(calls.llm, 1);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), original);
  assert.equal(notices.length, 1);
  assert.match(notices[0].notice.text, /📌 Записал правило для навыка/);
  assert.deepEqual(notices[0].deliver, {});

  // 3. Same problem again: proposal through the host lifecycle, auto-accepted under the grant.
  const second = await report('инцидент: опять неправильный формат ответа');
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.status, 'activated');
  const installed = fs.readFileSync(skillFile, 'utf8');
  assert.ok(installed.includes('## Incident rules\n- ' + RULE));
  assert.equal(calls.llm, 2);
  assert.ok(calls.semantic >= 1);
  assert.equal(calls.independent, 1);
  assert.equal(notices.length, 2);
  assert.match(notices[1].notice.text, /✅ Проблема повторилась — правило добавлено в навык /);
  assert.equal(notices[1].notice.data.proposalId, second.proposalId);

  const proposals = path.join(root, 'state', 'dna-evolution-proposals');
  const proposal = JSON.parse(fs.readFileSync(path.join(proposals, second.proposalId + '.json'), 'utf8'));
  assert.equal(proposal.proposal.incidentIds.length, 2);
  assert.equal(proposal.proposal.targetLayer, 'L2');
  const review = JSON.parse(fs.readFileSync(path.join(proposals, second.proposalId + '.review.json'), 'utf8'));
  assert.equal(review.l2SkillBinding.review.reviewerAgentId, 'dna-reviewer');
  assert.equal(review.reviewStatus, 'unverified-model-hypotheses');
  const history = fs.readdirSync(proposals).filter(name => name.startsWith(second.proposalId));
  const ledger = JSON.parse(fs.readFileSync(path.join(root, 'state', 'dna-auto-trigger.json'), 'utf8'));
  const budgetUsed = ledger.providerBudget.used;
  assert.equal(budgetUsed, calls.llm + calls.semantic + calls.independent);

  // 4. Redelivered message: no second analysis, no second write.
  const callsBefore = { ...calls };
  adapter.onMessageReceived({ content: 'инцидент: опять неправильный формат ответа' },
    { agentId: 'main', ...owner, conversationId: 'telegram:123', messageId: 'm' + messageNumber,
      sessionKey: 'agent:main:telegram:direct:123' });
  await adapter.waitForBackground();
  assert.deepEqual(calls, callsBefore);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), installed);
  assert.equal(notices.length, 2);

  // 5. Settled incidents never regroup; a third, unrelated incident is only recorded.
  const third = await report('incident: UNRELATED greeting problem');
  assert.equal(third.status, 'recorded-awaiting-recurrence');
  assert.equal(fs.readFileSync(skillFile, 'utf8'), installed);

  // 6. Independent reviewer rejects: proposal refused, nothing written.
  reviewerDecision = 'rejected';
  const fourth = await report('incident: UNRELATED greeting problem again');
  assert.equal(fourth.ok, false);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), installed);
  assert.match(notices.at(-1).notice.text, /правило не внесено/);
  assert.match(notices.at(-1).notice.text, /нужны новые инциденты/);
  reviewerDecision = 'approved';

  // 7. Grant disabled: lifecycle refuses before any model call.
  config = makeConfig({ l2ActivationGrants: [] });
  const llmBefore = calls.llm;
  const fifth = await report('incident: something else');
  assert.equal(fifth.stage, 'activation-preflight');
  assert.equal(fifth.reason, 'no-granted-l2-skill');
  assert.match(notices.at(-1).notice.text, /не разобран — .*no-granted-l2-skill\)?\. Ничего не менял/);
  assert.equal(calls.llm, llmBefore);

  // 8. The host's own owner-incident advisory switched off: DNA Light passes preflight and
  //    still goes through the shared daily budget (spent by now, so the call is refused).
  config = makeConfig({ ownerIncidentAdvisory: { enabled: false, agentId: 'claw' } });
  const sixth = await report('incident: yet another');
  assert.deepEqual([sixth.stage, sixth.reason], ['investigation', 'provider-budget-exhausted']);
  assert.equal(calls.llm, llmBefore);

  // 9. Standing policy (shared budget) switched off: refuses before any model call.
  config = makeConfig({ autoHandoffPolicy: { enabled: false } });
  const seventh = await report('incident: and one more');
  assert.deepEqual([seventh.stage, seventh.reason], ['activation-preflight', 'standing-policy-not-enabled']);
  assert.equal(calls.llm, llmBefore);

  if (process.env.SHOW_NOTICES) notices.forEach(n => console.log("--- " + n.notice.text));
  console.log(JSON.stringify({
    result: 'PASS', workspace: base, proposalId: second.proposalId, proposalFiles: history.length,
    calls, budgetUsed, notices: notices.length, l0Sha: live.l0Sha,
  }));
})().catch(error => {
  console.error('FAIL', error && error.stack || error);
  console.error(logs.join('\n'));
  process.exit(1);
});
