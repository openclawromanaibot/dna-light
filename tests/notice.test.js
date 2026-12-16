'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderNotice, renderEnforcementNotice } = require('../src/notice');

const rule = { skill: 'brief-communication', instruction: 'Answer  in\tat most three sentences.', recurrenceOf: '' };
const verdict = (kind, extra = {}) => ({ verdict: kind, summary: 'Claw reported a dead run as alive.',
  cause: 'A stale lock with a reused PID.', facts: ['lock pid 7104 (state/pipeline.lock)'], rule: null, violated: null, ...extra });

test('missing rule: findings plus the recorded candidate', () => {
  const text = renderNotice({ ok: true, stage: 'completed', verdict: verdict('missing-rule', { rule }),
    activation: { ok: true, status: 'recorded-awaiting-recurrence' } });
  assert.match(text, /Расследование: нужного правила нет/);
  assert.match(text, /Что случилось: Claw reported a dead run as alive\./);
  assert.match(text, /Причина: A stale lock/);
  assert.match(text, /• lock pid 7104/);
  assert.match(text, /Answer in at most three sentences\./);
  assert.match(text, /Навык пока не изменён/);
});

test('recurrence: activated, and a refused one says whether the pair stays open', () => {
  assert.match(renderNotice({ ok: true, stage: 'completed', verdict: verdict('missing-rule', { rule }),
    activation: { ok: true, status: 'activated', proposalId: 'dna-light-0123' } }), /правило добавлено в навык brief-communication[\s\S]*dna-light-0123/);
  const base = { ok: false, stage: 'activation', verdict: verdict('missing-rule', { rule }) };
  assert.match(renderNotice({ ...base, reason: 'input-rejected', activation: { proposalId: 'dna-light-1', recurrenceOf: 'owner-a' } }), /закрыты/);
  assert.match(renderNotice({ ...base, reason: 'model-unavailable', activation: { proposalId: 'dna-light-1', recurrenceOf: 'owner-a' } }), /остаются открытыми/);
});

test('violated rule: quote and the confirmation command', () => {
  const text = renderNotice({ ok: true, stage: 'enforcement-proposed', enforcement: { id: 'abcd1234' },
    verdict: verdict('rule-violated', { violated: { file: 'skills/hh-run-status/SKILL.md', quote: 'Read the stage from state, never from the scripts.' } }) });
  assert.match(text, /нарушено существующее правило/);
  assert.match(text, /skills\/hh-run-status\/SKILL\.md/);
  assert.match(text, /«Read the stage from state, never from the scripts\.»/);
  assert.match(text, /\/dnaenforce abcd1234/);
});

test('defect and unclear are reported without changes', () => {
  assert.match(renderNotice({ ok: true, stage: 'reported', verdict: verdict('defect') }), /исправить код или инфраструктуру/);
  assert.match(renderNotice({ ok: true, stage: 'reported', verdict: verdict('unclear') }), /причина не установлена[\s\S]*ничего не меняю/);
});

test('refusals before or during the investigation explain the reason', () => {
  assert.match(renderNotice({ ok: false, stage: 'activation-preflight', reason: 'dna-lifecycle-unavailable' }),
    /процесс DNA недоступен \(dna-lifecycle-unavailable\)\. Расследование не запускалось/);
  assert.match(renderNotice({ ok: false, stage: 'investigation', reason: 'opencode-timeout' }), /не уложился во время/);
  assert.match(renderNotice({ ok: false, stage: 'analysis', reason: 'skill-not-authorized', verdict: verdict('missing-rule') }),
    /Правило не записано: правило относится к навыку вне гранта/);
  assert.match(renderNotice({ ok: false, stage: 'investigation', reason: 'Bad <reason>' }), /не обработан: unknown/);
});

test('no notice for redelivered or unauthenticated messages', () => {
  assert.equal(renderNotice({ ok: false, stage: 'activation', reason: 'incident-already-handled' }), null);
  assert.equal(renderNotice({ ok: false, stage: 'authentication', reason: 'owner-authentication-refused' }), null);
  assert.equal(renderNotice(null), null);
});

test('enforcement report: changes, verification, rollback and backups', () => {
  const text = renderEnforcementNotice({ id: 'abcd1234', backupDir: 'C:\\b\\abcd1234', plan: {
    status: 'done', quote: 'Never report from root tracker.',
    report: { done: true, summary: 'Added a before_tool_call guard.', changes: [{ path: 'C:\\x\\guard.js', what: 'new hook' }],
      backups: [], rollback: 'Remove the plugin entry.', verification: 'Blocked a test call.' } } });
  assert.match(text, /принуждение abcd1234 выполнено/);
  assert.match(text, /• C:\\x\\guard\.js: new hook/);
  assert.match(text, /Проверка: Blocked a test call\./);
  assert.match(text, /Откат: Remove the plugin entry\./);
  assert.match(renderEnforcementNotice({ id: 'abcd1234', plan: null, reason: 'enforcement-busy' }), /не запущено/);
  assert.match(renderEnforcementNotice({ id: 'abcd1234', backupDir: 'b', plan: { status: 'failed', reason: 'opencode-timeout', report: null } }),
    /не выполнено: OpenCode не уложился|не выполнено: opencode-timeout|не выполнено/);
});
