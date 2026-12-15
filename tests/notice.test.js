'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderNotice } = require('../src/notice');

const analysis = { skill: 'brief-communication', instruction: 'Answer  in\tat most three sentences.' };

test('first incident: recorded, skill unchanged, waiting for recurrence', () => {
  const text = renderNotice({ ok: true, stage: 'completed', instruction: analysis,
    activation: { ok: true, status: 'recorded-awaiting-recurrence', incidentId: 'owner-1' } });
  assert.match(text, /инцидент записан/);
  assert.match(text, /Навык: brief-communication/);
  assert.match(text, /Правило-кандидат: Answer in at most three sentences\./);
  assert.match(text, /Навык пока не изменён/);
});

test('recurrence: activated and already-current', () => {
  const activated = renderNotice({ ok: true, stage: 'completed', instruction: analysis,
    activation: { ok: true, status: 'activated', proposalId: 'dna-light-0123' } });
  assert.match(activated, /правило добавлено в навык brief-communication/);
  assert.match(activated, /Proposal: dna-light-0123/);
  const current = renderNotice({ ok: true, stage: 'completed', instruction: analysis,
    activation: { ok: true, status: 'already-current', proposalId: 'dna-light-0123' } });
  assert.match(current, /уже есть в навыке brief-communication/);
});

test('recurrence failure says whether the pair is closed or stays open', () => {
  const rejected = renderNotice({ ok: false, stage: 'activation', reason: 'independent-review-rejected',
    analysis, activation: { ok: false, reason: 'independent-review-rejected', proposalId: 'dna-light-1',
      recurrenceOf: 'owner-a', incidentId: 'owner-b' } });
  assert.match(rejected, /правило не внедрено: independent-review-rejected/);
  assert.match(rejected, /закрыты/);
  const retry = renderNotice({ ok: false, stage: 'activation', reason: 'model-unavailable',
    analysis, activation: { ok: false, reason: 'model-unavailable', proposalId: 'dna-light-1',
      recurrenceOf: 'owner-a', incidentId: 'owner-b' } });
  assert.match(retry, /остаются открытыми/);
});

test('refusals before or during analysis explain the reason', () => {
  assert.match(renderNotice({ ok: false, stage: 'activation-preflight', reason: 'dna-lifecycle-unavailable' }),
    /процесс DNA недоступен \(dna-lifecycle-unavailable\)\. Модель не вызывалась/);
  assert.match(renderNotice({ ok: false, stage: 'analysis', reason: 'provider-budget-exhausted' }),
    /дневной лимит/);
  assert.match(renderNotice({ ok: false, stage: 'analysis', reason: 'Bad <reason>' }), /не обработан: unknown/);
});

test('no notice for redelivered or unauthenticated messages', () => {
  assert.equal(renderNotice({ ok: false, stage: 'activation', reason: 'incident-already-handled' }), null);
  assert.equal(renderNotice({ ok: false, stage: 'authentication', reason: 'owner-authentication-refused' }), null);
  assert.equal(renderNotice(null), null);
});
