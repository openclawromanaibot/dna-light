'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createReviewer, parseReview, reviewerArgs, secretDenyRules } = require('../src/reviewer');
const { createActions } = require('../src/actions');
const { renderPlanNotice } = require('../src/notice');

const current = { kind: 'fix', problem: 'Кнопка молчит.', cause: 'Старый ключ.', plan: ['Обновить страницу.'],
  check: 'Нажать.', rollback: 'Вернуть.', details: 'see https://github.com/o/r/pull/9' };
const record = { id: 'abcd1234', kind: 'fix', file: '', quote: '', summary: 's', cause: 'c', facts: ['f1'], revisions: [] };
const advice = { advice: 'reject', reason: 'Ключ не менялся.', risky: false, risk: '', checked: ['token file is from October'],
  objections: 'The token never changed; restart the listener.' };

const fakeClaude = ({ stdout = '', code = 0, hang = false, calls = [] }) => (command, args, options) => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { on() {}, end(text) { calls.push({ command, args, options, stdin: text }); } };
  child.kill = () => {};
  if (!hang) setImmediate(() => { child.stdout.emit('data', stdout); child.emit('close', code); });
  return child;
};
const answer = value => JSON.stringify({ is_error: false, result: 'Checked.\n' + JSON.stringify(value) });

const withRoot = async run => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-rev-'));
  try { await run(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
};

test('the reviewer can only read: no shell, search, edits, web, MCP or user settings', () => {
  const args = reviewerArgs({ dirs: ['C:\\a', 'C:\\b'], model: 'opus' });
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(args.includes('--restricted') && args.includes('--strict-mcp-config'));
  assert.equal(args.filter(item => item === '--add-dir').length, 2);
  assert.ok(!args.some(item => /dangerously|bypass|Bash|allowed/i.test(item)));
  const { deny } = JSON.parse(args[args.indexOf('--settings') + 1]).permissions;
  for (const name of ['*secret*', '*token*', '.ssh/**', '*openclaw.json*', '*storage-state*', '*session*']) {
    assert.ok(deny.includes('Read(//**/' + name + ')'), name);
  }
  assert.deepEqual(deny, secretDenyRules());
});

test('sends the plan and live facts over stdin, without gateway API keys', async () => withRoot(async root => {
  const calls = [];
  let asked;
  const review = createReviewer({ homeDir: root, env: { PATH: 'p', ANTHROPIC_API_KEY: 'k', CLAUDECODE: '1' }, command: 'claude',
    live: async input => { asked = input; return 'LIVE-FACTS'; }, spawn: fakeClaude({ stdout: answer(advice), calls }) });
  const result = await review({ plan: record, current, workspace: root, workDir: path.join(root, 'w') });
  assert.deepEqual(result, { ok: true, value: advice });
  assert.deepEqual(asked.prs, ['https://github.com/o/r/pull/9']);
  assert.match(calls[0].stdin, /Старый ключ\.[\s\S]*LIVE-FACTS/);
  assert.deepEqual(calls[0].options.env, { PATH: 'p' });
}));

test('a broken reviewer is "not reviewed", never an approval', async () => withRoot(async root => {
  const run = (spawn, extra = {}) => createReviewer({ homeDir: root, command: 'claude', live: async () => '', spawn, ...extra })(
    { plan: record, current, workspace: root, workDir: path.join(root, 'w') });
  assert.equal((await run(fakeClaude({ hang: true }), { timeoutMs: 20 })).reason, 'claude-timeout');
  assert.equal((await run(() => { throw new Error('x'); })).reason, 'claude-start-failed');
  assert.equal((await run(fakeClaude({ stdout: JSON.stringify({ is_error: true, result: 'limit' }), code: 1 }))).reason, 'claude-failed');
  assert.equal((await run(fakeClaude({ stdout: answer({ advice: 'yes' }) }))).reason, 'invalid-review');
  assert.equal((await run(fakeClaude({}), { live: async () => { throw new Error('x'); } })).reason, 'claude-failed');
  assert.equal(parseReview(JSON.stringify({ ...advice, advice: 'approve', checked: [] })).value.advice, 'unsure');
  // Only an explicit "not risky" counts, and a named risk overrides it.
  for (const odd of [{ risky: undefined }, { risky: 'false' }, { risky: true }, { risky: false, risk: 'Удаляет файлы.' }]) {
    assert.equal(parseReview(JSON.stringify({ ...advice, ...odd })).value.risky, true);
  }
}));

test('advice is stored with the plan; «согласен» hands the objections to the planner', async () => withRoot(async root => {
  const runs = [];
  let outcome = { ok: true, value: advice };
  const actions = createActions({ agentId: 'main', homeDir: root, storeDir: () => path.join(root, 'ws', 'state', 'dna-light'),
    review: async () => { if (!outcome) throw new Error('x'); return outcome; },
    runOpenCode: async input => { runs.push(input); return { ok: true, text: JSON.stringify(current) }; } });
  const { id } = actions.propose({ ref: 'a'.repeat(64),
    verdict: { verdict: 'defect', summary: 's', cause: 'c', facts: [], action: '', violated: null } });
  const planned = await actions.plan(id);
  assert.equal(planned.plan.status, 'awaiting-owner');
  assert.equal(planned.plan.review.advice, 'reject');

  actions.reject(id);
  outcome = null;
  assert.equal(actions.feedback(id, 'Согласен.').replan, true);
  assert.equal(actions.get(id).review, null);
  const second = await actions.plan(id);
  assert.match(runs[1].task, /agrees with the independent reviewer \(Claude\): The token never changed/);
  assert.deepEqual([second.plan.status, second.plan.review.failure], ['awaiting-owner', 'claude-failed']);

  // Without objections the owner's word is passed on as it is.
  actions.reject(id);
  actions.feedback(id, 'согласен');
  assert.equal(actions.get(id).revisions[1].feedback, 'согласен');
}));

test('the plan message shows the advice and always keeps both buttons', () => {
  const render = review => renderPlanNotice({ plan: { ...record, current, review } });
  assert.match(render(advice).text, /↩️ Откат: Вернуть\.\n\n🔴 Claude проверил: советую отклонить\.\nКлюч не менялся\.$/);
  assert.match(render({ ...advice, advice: 'approve', risk: 'Удаляет файлы.' }).text, /🟢 [\s\S]*⚠️ Необратимое или внешнее действие: Удаляет файлы\.$/);
  assert.match(render({ ...advice, advice: 'unsure' }).text, /🟡 /);
  assert.match(render({ advice: 'none', failure: 'claude-failed' }).text, /⚪ Claude план не проверил: Claude не ответил/);
  assert.doesNotMatch(render(undefined).text, /Claude/);
  for (const review of [advice, undefined, { advice: 'none', failure: 'claude-timeout' }]) {
    assert.equal(render(review).presentation.blocks[0].buttons.length, 2);
  }
});
