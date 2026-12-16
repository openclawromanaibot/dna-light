'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createActions, applyConfig, planConfig, parsePlan, parseReport } = require('../src/actions');

const violation = { verdict: 'rule-violated', summary: 'Claw guessed a cause.', cause: 'Ignored the skill.', facts: ['f1'],
  action: 'Блокировать догадки.', violated: { file: 'skills/hh-run-status/SKILL.md', quote: 'Read the stage from state, never from the scripts.' } };
const defect = { verdict: 'defect', summary: 'Button press was not recorded.', cause: 'Hook not loaded.', facts: [],
  action: 'Загрузить хуки ревью.', violated: null };
const plan = { kind: 'fix', problem: 'Кнопка не сработала.', cause: 'Обработчик не загружен.', plan: ['Загрузить хуки.'],
  check: 'Нажать кнопку.', rollback: 'Вернуть конфиг.', details: 'hooks dir' };
const report = { done: true, summary: 'Хуки загружены.', changes: [{ path: 'x', what: 'y' }], backups: ['b'],
  rollback: 'Delete x.', verification: 'ok', pr: 'https://github.com/o/r/pull/9' };

const setup = answers => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-act-'));
  const runs = [];
  const actions = createActions({
    agentId: 'main', homeDir: root, storeDir: () => path.join(root, 'ws', 'state', 'dna-light'),
    runOpenCode: async input => { runs.push(input); return answers(input); },
  });
  return { root, runs, actions, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
};

test('propose -> plan (read-only, skill) -> approve (auto) -> done, recorded in the registry', async () => {
  const { root, runs, actions, cleanup } = setup(input => ({ ok: true,
    text: JSON.stringify(input.title.startsWith('dna-plan-') ? plan : report) }));
  try {
    const { id, kind } = actions.propose({ verdict: defect, ref: 'd'.repeat(64), sessionKey: 'agent:main:main' });
    assert.equal(kind, 'fix');
    assert.equal(actions.propose({ verdict: defect, ref: 'd'.repeat(64) }).id, id);
    assert.equal((await actions.approve(id)).reason, 'plan-planning');

    const planned = await actions.plan(id);
    assert.equal(planned.plan.status, 'awaiting-owner');
    assert.deepEqual(planned.plan.current.plan, ['Загрузить хуки.']);
    assert.equal(runs[0].auto, undefined);
    assert.equal(runs[0].config.permission.shell, 'deny');
    assert.equal(runs[0].cwd, path.join(root, 'ws'));
    assert.match(runs[0].task, /phase: plan[\s\S]*Load the skill `dna-remediation`[\s\S]*Investigator's suggestion: Загрузить хуки ревью\./);

    const applied = await actions.approve(id);
    assert.equal(applied.plan.status, 'done');
    assert.equal(applied.plan.report.pr, 'https://github.com/o/r/pull/9');
    assert.equal(runs[1].auto, true);
    assert.match(runs[1].task, /phase: apply[\s\S]*Approved plan[\s\S]*Загрузить хуки\.[\s\S]*Details: hooks dir/);
    assert.equal(applied.backupDir, path.join(root, '.openclaw', 'backups', 'dna-actions', id));
    const registry = JSON.parse(fs.readFileSync(path.join(root, 'ws', 'state', 'dna-light', 'guardrails.json'), 'utf8'));
    assert.deepEqual([registry.items[0].id, registry.items[0].kind, registry.items[0].instruction], [id, 'fix', null]);
    assert.match(registry.items[0].reviewBy, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(registry.items[0].status, 'pending');
    assert.ok(Date.parse(registry.items[0].reviewBy) - Date.parse(registry.items[0].at.slice(0, 10)) <= 7 * 864e5);
    assert.deepEqual(registry.items[0].plan.plan, ['Загрузить хуки.']);
    assert.match(runs[1].task, /Work folder \(clones go here\): `[^`]*opencode[\\/]apply-/);
    assert.equal((await actions.approve(id)).reason, 'plan-done');
  } finally { cleanup(); }
});

test('reject -> feedback -> a new plan with the feedback; three rejections close it; «отмена» closes it', async () => {
  const { runs, actions, cleanup } = setup(() => ({ ok: true, text: JSON.stringify(plan) }));
  try {
    const { id } = actions.propose({ verdict: violation, ref: 'a'.repeat(64) });
    await actions.plan(id);
    assert.equal(actions.awaitingFeedback(), null);
    assert.equal(actions.reject(id).ok, true);
    assert.equal(actions.awaitingFeedback().id, id);
    assert.equal(actions.feedback(id, 'Сделай через политику.').replan, true);
    await actions.plan(id);
    assert.match(runs[1].task, /Owner feedback: Сделай через политику\./);
    assert.match(runs[1].task, /Instruction not followed[\s\S]*Read the stage from state/);

    actions.reject(id);
    actions.feedback(id, 'Нет.');
    await actions.plan(id);
    actions.reject(id);
    const last = actions.feedback(id, 'Опять нет.');
    assert.deepEqual([last.replan, last.plan.status, last.plan.reason], [false, 'closed', 'revisions-exhausted']);

    const other = actions.propose({ verdict: violation, ref: 'b'.repeat(64) }).id;
    await actions.plan(other);
    actions.reject(other);
    assert.equal(actions.feedback(other, 'отмена').plan.status, 'closed');
  } finally { cleanup(); }
});

test('failures are recorded; parallel applies are refused; «none» closes the plan', async () => {
  let release;
  const { actions, cleanup } = setup(input => input.title.startsWith('dna-plan-')
    ? { ok: true, text: JSON.stringify(plan) }
    : new Promise(resolve => { release = resolve; }));
  try {
    const first = actions.propose({ verdict: defect, ref: 'c'.repeat(64) }).id;
    const second = actions.propose({ verdict: violation, ref: 'c'.repeat(64) }).id;
    await actions.plan(first);
    await actions.plan(second);
    const running = actions.approve(first);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await actions.approve(second)).reason, 'action-busy');
    release({ ok: false, reason: 'opencode-timeout' });
    const result = await running;
    assert.deepEqual([result.plan.status, result.plan.reason], ['failed', 'opencode-timeout']);
  } finally { cleanup(); }

  const none = setup(() => ({ ok: true, text: JSON.stringify({ ...plan, kind: 'none', plan: [] }) }));
  try {
    const id = none.actions.propose({ verdict: defect, ref: 'e'.repeat(64) }).id;
    assert.equal((await none.actions.plan(id)).plan.status, 'closed');
  } finally { none.cleanup(); }
});

test('policies and parsing', () => {
  const apply = applyConfig('C:\\ws').permission;
  assert.equal(apply.edit['*'], 'allow');
  assert.equal(apply.edit['*dna-light*'], 'deny');
  assert.equal(apply.edit['C:\\ws\\AGENTS.md'], 'deny');
  const planning = planConfig().permission;
  assert.deepEqual([planning.edit, planning.shell, planning.grep, planning.skill], ['deny', 'deny', 'deny', 'allow']);
  assert.equal(parsePlan('nothing').ok, false);
  assert.equal(parsePlan(JSON.stringify({ ...plan, plan: [] })).ok, false);
  assert.equal(parsePlan(JSON.stringify({ ...plan, plan: ['1', '2', '3', '4', '5', '6'] })).value.plan.length, 5);
  assert.equal(parseReport(JSON.stringify({ ...report, pr: 'javascript:alert(1)' })).value.pr, '');
  assert.equal(parseReport(JSON.stringify(report)).value.fixedLive, false);
  assert.equal(parseReport(JSON.stringify({ ...report, fixed_live: true })).value.fixedLive, true);
  assert.equal(parseReport(JSON.stringify({ ...report, done: false, fixed_live: true })).value.fixedLive, false);
});
