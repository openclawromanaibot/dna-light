'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderNotice, renderPlanNotice, renderActionNotice } = require('../src/notice');

const rule = { skill: 'brief-communication', instruction: 'Answer  in\tat most three sentences.', recurrenceOf: '' };
const verdict = (kind, extra = {}) => ({ verdict: kind, summary: 'Claw reported a dead run as alive.',
  cause: 'A stale lock with a reused PID.', facts: ['lock pid 7104 (state/pipeline.lock)'],
  owner: 'Клешня сказала, что прогон жив, а он упал.', action: 'Проверять процесс по командной строке.',
  rule: null, violated: null, ...extra });
const lines = text => text.split('\n').length;

test('short notice: verdict, plain explanation, no investigator details', () => {
  const text = renderNotice({ ok: true, stage: 'completed', verdict: verdict('missing-rule', { rule }),
    activation: { ok: true, status: 'recorded-awaiting-recurrence' } });
  assert.match(text, /^🧬 DNA: инцидент разобран\n📝 /);
  assert.match(text, /Клешня сказала, что прогон жив, а он упал\./);
  assert.match(text, /📌 Записал правило для навыка brief-communication: «Answer in at most three sentences\.»/);
  assert.match(text, /если проблема повторится/);
  assert.doesNotMatch(text, /A stale lock|pid 7104|Claw reported/);
  assert.ok(lines(text) <= 6);
});

test('the English summary is the fallback when the owner text is missing', () => {
  assert.match(renderNotice({ ok: true, stage: 'reported', verdict: verdict('unclear', { owner: '', action: '' }) }),
    /Claw reported a dead run as alive\.[\s\S]*отметьте инцидент снова[\s\S]*Ничего не менял/);
});

test('recurrence: activated, and a refused one says whether the pair stays open', () => {
  assert.match(renderNotice({ ok: true, stage: 'completed', verdict: verdict('missing-rule', { rule }),
    activation: { ok: true, status: 'activated', proposalId: 'dna-light-0123' } }), /✅ Проблема повторилась — правило добавлено в навык brief-communication/);
  const base = { ok: false, stage: 'activation', verdict: verdict('missing-rule', { rule }) };
  assert.match(renderNotice({ ...base, reason: 'input-rejected', activation: { proposalId: 'dna-light-1', recurrenceOf: 'owner-a' } }), /нужны новые инциденты/);
  assert.match(renderNotice({ ...base, reason: 'model-unavailable', activation: { proposalId: 'dna-light-1', recurrenceOf: 'owner-a' } }), /повторит попытку/);
});

test('a remedy plan: short essence, numbered steps, Approve and Reject buttons', () => {
  const plan = { id: 'abcd1234', kind: 'enforce', revisions: [], current: { kind: 'enforce',
    problem: 'Клешня назвала причину без проверки.', cause: 'Правило ничто не проверяет.',
    plan: ['Добавить проверку.', 'Проверить на тесте.'], check: 'Тестовый ответ блокируется.', rollback: 'Убрать хук.' } };
  const { text, presentation } = renderPlanNotice({ plan, verdict: verdict('rule-violated') });
  assert.match(text, /^🧬 DNA: инцидент разобран\n🚫 Агент нарушил своё же правило\.\nКлешня назвала причину без проверки\.\nПричина: /);
  assert.match(text, /🛠 План:\n1\. Добавить проверку\.\n2\. Проверить на тесте\.\n✔️ Проверка: .*\n↩️ Откат: Убрать хук\.$/);
  assert.deepEqual(presentation.blocks[0].buttons.map(b => [b.label, b.action.value]),
    [['✅ Одобрить', 'dnalight:ok:abcd1234'], ['❌ Отклонить', 'dnalight:no:abcd1234']]);
  const second = renderPlanNotice({ plan: { ...plan, revisions: [{ feedback: 'x' }] } });
  assert.match(second.text, /^🔁 DNA: новый план с учётом вашего ответа \(2 из 3\)/);
  const none = renderPlanNotice({ plan: { ...plan, current: { ...plan.current, kind: 'none' } }, verdict: verdict('defect') });
  assert.match(none.text, /Делать ничего не нужно/);
  assert.equal(none.presentation, undefined);
  assert.match(renderNotice({ ok: true, stage: 'action-proposed', planReason: 'opencode-timeout', verdict: verdict('defect') }),
    /🛠 [\s\S]*⚠️ Не удалось подготовить план исправления: OpenCode не уложился/);
});

test('refusals explain the reason', () => {
  assert.match(renderNotice({ ok: false, stage: 'activation-preflight', reason: 'dna-lifecycle-unavailable' }),
    /⚠️ DNA: инцидент не разобран — процесс DNA недоступен \(dna-lifecycle-unavailable\)\. Ничего не менял\./);
  assert.match(renderNotice({ ok: false, stage: 'investigation', reason: 'opencode-timeout' }), /OpenCode не уложился во время/);
  assert.match(renderNotice({ ok: false, stage: 'analysis', reason: 'skill-not-authorized', verdict: verdict('missing-rule') }),
    /Правило не записано: правило относится к навыку вне гранта/);
  assert.match(renderNotice({ ok: false, stage: 'investigation', reason: 'Bad <reason>' }), /не разобран — unknown/);
});

test('no notice for redelivered or unauthenticated messages', () => {
  assert.equal(renderNotice({ ok: false, stage: 'activation', reason: 'incident-already-handled' }), null);
  assert.equal(renderNotice({ ok: false, stage: 'authentication', reason: 'owner-authentication-refused' }), null);
  assert.equal(renderNotice(null), null);
});

test('action report: summary, PR, rollback and backups', () => {
  const text = renderActionNotice({ id: 'abcd1234', backupDir: 'C:\\b\\abcd1234', plan: {
    status: 'done', kind: 'fix',
    report: { done: true, summary: 'Хуки ревью снова загружаются.', pr: 'https://github.com/o/r/pull/7',
      changes: [{ path: 'C:\\x\\openclaw.json', what: 'hooks dir' }], backups: [], rollback: 'Вернуть копию.', verification: 'ok' } } });
  assert.match(text, /^✅ DNA: исправление abcd1234 готово\.\nХуки ревью снова загружаются\./);
  assert.match(text, /🔗 PR: https:\/\/github\.com\/o\/r\/pull\/7 — его нужно слить\./);
  assert.match(text, /↩️ Откат: Вернуть копию\./);
  assert.match(text, /💾 Копии до изменений: C:\\b\\abcd1234/);
  assert.match(renderActionNotice({ id: 'abcd1234', plan: null, reason: 'action-busy' }), /не запущено — уже выполняется другое действие/);
  assert.match(renderActionNotice({ id: 'abcd1234', backupDir: 'b', plan: { status: 'failed', reason: 'opencode-timeout', report: null } }),
    /не выполнено — OpenCode не уложился|не выполнено — /);
});
