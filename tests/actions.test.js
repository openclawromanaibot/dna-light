'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createActions, enforcerConfig, parseReport } = require('../src/actions');

const verdict = { verdict: 'rule-violated', summary: 'Claw guessed a cause.', cause: 'Ignored the skill.', facts: ['f1'],
  violated: { file: 'skills/hh-run-status/SKILL.md', quote: 'Read the stage from state, never from the scripts.' } };

const setup = runOpenCode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-enf-'));
  const runs = [];
  const enforcement = createActions({
    agentId: 'main', homeDir: root, storeDir: () => path.join(root, 'state', 'dna-light'),
    runOpenCode: async input => { runs.push(input); return runOpenCode(input); },
  });
  return { root, runs, enforcement, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
};
const report = { done: true, summary: 'Added a guard.', changes: [{ path: 'x', what: 'y' }], backups: ['b'],
  rollback: 'Delete x.', verification: 'Blocked a test.' };

test('a plan waits for the owner; execution runs OpenCode once with full rights except DNA and instructions', async () => {
  const { root, runs, enforcement, cleanup } = setup(async () => ({ ok: true, text: 'Done.\n' + JSON.stringify(report) }));
  try {
    const { id } = enforcement.propose({ verdict, ref: 'a'.repeat(64) });
    assert.match(id, /^[a-f0-9]{8}$/);
    assert.equal(enforcement.propose({ verdict, ref: 'a'.repeat(64) }).id, id);
    assert.equal(enforcement.get(id).status, 'awaiting-owner');
    assert.equal(runs.length, 0);

    const result = await enforcement.execute(id);
    assert.equal(result.plan.status, 'done');
    assert.equal(result.plan.report.summary, 'Added a guard.');
    assert.equal(result.backupDir, path.join(root, '.openclaw', 'backups', 'dna-actions', id));
    assert.equal(runs.length, 1);
    assert.equal(runs[0].auto, true);
    assert.match(runs[0].task, /Read the stage from state, never from the scripts\./);
    assert.match(runs[0].task, /Do not edit the agent's instructions/);
    assert.ok(runs[0].task.includes(result.backupDir));
    assert.equal((await enforcement.execute(id)).reason, 'plan-done');
    assert.equal(runs.length, 1);
  } finally { cleanup(); }
});

test('failures are recorded; unknown plans and parallel runs are refused', async () => {
  let release;
  const { enforcement, cleanup } = setup(() => new Promise(resolve => { release = resolve; }));
  try {
    const { id } = enforcement.propose({ verdict, ref: 'b'.repeat(64) });
    const other = enforcement.propose({ verdict, ref: 'c'.repeat(64) }).id;
    assert.equal((await enforcement.execute('ffffffff')).reason, 'unknown-plan');
    const first = enforcement.execute(id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await enforcement.execute(other)).reason, 'action-busy');
    release({ ok: false, reason: 'opencode-timeout' });
    const result = await first;
    assert.deepEqual([result.plan.status, result.plan.reason], ['failed', 'opencode-timeout']);
  } finally { cleanup(); }
});

test('enforcer policy and report parsing', () => {
  const { permission } = enforcerConfig('C:\\ws');
  assert.equal(permission.edit['*'], 'allow');
  assert.equal(permission.edit['*dna-light*'], 'deny');
  assert.equal(permission.edit['C:\\ws\\AGENTS.md'], 'deny');
  assert.equal(parseReport('nothing').ok, false);
  assert.equal(parseReport(JSON.stringify({ ...report, done: false })).value.done, false);
});

test('a defect becomes a fix plan whose task verifies the cause and fixes code only through a pull request', async () => {
  const { runs, enforcement, cleanup } = setup(async () => ({ ok: true, text: JSON.stringify({ ...report, pr: 'https://github.com/o/r/pull/9' }) }));
  try {
    const defect = { verdict: 'defect', summary: 'Button press was not recorded.', cause: 'Hook not loaded.', facts: [],
      action: 'Загрузить хуки ревью.', violated: null };
    const { id, kind } = enforcement.propose({ verdict: defect, ref: 'd'.repeat(64) });
    assert.equal(kind, 'fix');
    const result = await enforcement.execute(id);
    assert.equal(result.plan.report.pr, 'https://github.com/o/r/pull/9');
    assert.match(runs[0].task, /# Fix a defect/);
    assert.match(runs[0].task, /Verify the cause on the live host first/);
    assert.match(runs[0].task, /Never merge it\./);
    assert.match(runs[0].task, /Suggested action: Загрузить хуки ревью\./);
    assert.match(runs[0].title, /^dna-fix-/);
    assert.equal(parseReport(JSON.stringify({ ...report, pr: 'javascript:alert(1)' })).value.pr, '');
  } finally { cleanup(); }
});
