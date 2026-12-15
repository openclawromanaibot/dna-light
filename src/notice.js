'use strict';

const { RETRYABLE_REASONS } = require('./dna-lifecycle-bridge');

const REASON_TEXT = Object.freeze({
  'provider-budget-exhausted': 'исчерпан дневной лимит вызовов модели DNA',
  'no-applicable-skill': 'ни один разрешённый навык не подходит к этой проблеме',
  'skill-not-authorized': 'модель выбрала навык вне гранта',
  'no-actionable-instruction': 'модель не сформулировала применимое правило',
  'model-call-failed': 'вызов модели не удался',
  'dna-lifecycle-unavailable': 'процесс DNA недоступен',
  'proposal-store-unavailable': 'хранилище proposal DNA недоступно',
  'runtime-log-unavailable': 'нет контекста завершённого хода',
  'input-rejected': 'ревью DNA отклонило изменение',
  'no-granted-l2-skill': 'в гранте нет доступного навыка',
  'owner-incident-processing-not-enabled': 'обработка инцидентов владельца выключена',
});

const reasonText = reason => {
  const code = typeof reason === 'string' && /^[a-z0-9-]{1,80}$/.test(reason) ? reason : 'unknown';
  return REASON_TEXT[code] ? REASON_TEXT[code] + ' (' + code + ')' : code;
};

const oneLine = value => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '').slice(0, 600);
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(value) ? value : '';

/**
 * Render the owner-facing Telegram notice for one finished incident run.
 * Returns null when the owner should not be notified (a redelivered or
 * unauthenticated message). Pure: no I/O.
 * @param {any} result runIncident result
 * @returns {string|null}
 */
function renderNotice(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.stage === 'authentication' || result.stage === 'detection') return null;
  if (result.reason === 'incident-already-handled') return null;

  const analysis = result.instruction ?? result.analysis ?? {};
  const skill = safeId(analysis.skill);
  const rule = oneLine(analysis.instruction);
  const activation = result.activation && typeof result.activation === 'object' ? result.activation : {};
  const proposalId = safeId(activation.proposalId);

  if (result.ok === true) {
    if (activation.status === 'recorded-awaiting-recurrence') {
      return ['DNA Light: инцидент записан.',
        'Навык: ' + skill,
        'Правило-кандидат: ' + rule,
        'Навык пока не изменён: правило будет внедрено, когда та же проблема повторится.'].join('\n');
    }
    if (activation.status === 'activated') {
      return ['DNA Light: проблема повторилась, правило добавлено в навык ' + skill + '.',
        'Правило: ' + rule,
        'Прошло ревью DNA и независимого ревьюера, принято по гранту.' +
          (proposalId ? ' Proposal: ' + proposalId : '')].join('\n');
    }
    if (activation.status === 'already-current') {
      return 'DNA Light: проблема повторилась, но такое правило уже есть в навыке ' + skill +
        '. Навык не изменён.';
    }
    return 'DNA Light: инцидент обработан (' + reasonText(activation.status) + ').';
  }

  const why = reasonText(result.reason);
  if (result.stage === 'activation' && safeId(activation.recurrenceOf)) {
    const closed = Boolean(proposalId) && !RETRYABLE_REASONS.includes(result.reason);
    return ['DNA Light: повтор распознан, но правило не внедрено: ' + why + '.',
      'Навык ' + skill + ' не изменён.',
      closed
        ? 'Эти два инцидента закрыты; для новой попытки нужны новые инциденты.'
        : 'Инциденты остаются открытыми: следующий инцидент об этой проблеме повторит попытку.'].join('\n');
  }
  if (result.stage === 'activation-preflight') {
    return 'DNA Light: инцидент не обработан: ' + why + '. Модель не вызывалась, навыки не изменены.';
  }
  return 'DNA Light: инцидент не обработан: ' + why + '. Навыки не изменены.';
}

module.exports = { renderNotice };
