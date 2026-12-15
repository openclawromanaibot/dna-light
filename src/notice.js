'use strict';

const { RETRYABLE_REASONS } = require('./dna-lifecycle-bridge');

const REASON_TEXT = Object.freeze({
  'provider-budget-exhausted': 'исчерпан дневной лимит вызовов модели DNA',
  'no-applicable-skill': 'ни один разрешённый навык не подходит к этой проблеме',
  'skill-not-authorized': 'правило относится к навыку вне гранта',
  'no-actionable-instruction': 'следователь не сформулировал применимое правило',
  'dna-lifecycle-unavailable': 'процесс DNA недоступен',
  'proposal-store-unavailable': 'хранилище proposal DNA недоступно',
  'runtime-log-unavailable': 'нет контекста завершённого хода',
  'input-rejected': 'ревью DNA отклонило изменение',
  'no-granted-l2-skill': 'в гранте нет доступного навыка',
  'owner-incident-processing-not-enabled': 'обработка инцидентов владельца выключена',
  'investigation-failed': 'расследование не удалось',
  'opencode-timeout': 'следователь не уложился во время',
  'opencode-start-failed': 'не удалось запустить OpenCode',
  'opencode-failed': 'OpenCode завершился с ошибкой',
  'opencode-no-answer': 'OpenCode не дал ответа',
  'invalid-investigation-output': 'следователь вернул ответ не по формату',
  'enforcement-store-unavailable': 'хранилище планов принуждения недоступно',
});

const reasonText = reason => {
  const code = typeof reason === 'string' && /^[a-z0-9-]{1,80}$/.test(reason) ? reason : 'unknown';
  return REASON_TEXT[code] ? REASON_TEXT[code] + ' (' + code + ')' : code;
};

const oneLine = value => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '').slice(0, 600);
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(value) ? value : '';

const VERDICT_TEXT = Object.freeze({
  'rule-violated': 'нарушено существующее правило',
  'missing-rule': 'нужного правила нет',
  defect: 'дефект кода или инфраструктуры',
  unclear: 'причина не установлена',
});

/** Investigation block shared by every notice that has a verdict. */
const findings = verdict => {
  if (!verdict || typeof verdict !== 'object') return [];
  const lines = ['Расследование: ' + (VERDICT_TEXT[verdict.verdict] ?? 'без вердикта') + '.',
    'Что случилось: ' + oneLine(verdict.summary)];
  if (verdict.cause) lines.push('Причина: ' + oneLine(verdict.cause));
  for (const fact of (Array.isArray(verdict.facts) ? verdict.facts : []).slice(0, 5)) lines.push('• ' + oneLine(fact));
  return lines;
};

/**
 * Render the owner-facing notice for one finished incident run.
 * Returns null when the owner should not be notified (a redelivered or
 * unauthenticated message). Pure: no I/O.
 * @param {any} result runIncident result
 * @returns {string|null}
 */
function renderNotice(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.stage === 'authentication' || result.stage === 'detection') return null;
  if (result.reason === 'incident-already-handled') return null;

  const verdict = result.verdict;
  const head = findings(verdict);
  const rule = verdict?.rule ?? {};
  const skill = safeId(rule.skill);
  const text = oneLine(rule.instruction);
  const activation = result.activation && typeof result.activation === 'object' ? result.activation : {};
  const proposalId = safeId(activation.proposalId);
  const out = lines => ['DNA Light: инцидент разобран.', ...head, '', ...lines].join('\n');

  if (result.stage === 'enforcement-proposed') {
    const violated = verdict.violated;
    return out(['Нарушено: ' + violated.file, '«' + oneLine(violated.quote) + '»',
      'Предлагаю ввести инфраструктурное ограничение через OpenCode (с резервной копией и откатом).',
      'Чтобы запустить, отправьте: /dnaenforce ' + result.enforcement.id]);
  }
  if (result.stage === 'reported') {
    return out([verdict.verdict === 'defect'
      ? 'Правило агенту не поможет: нужно исправить код или инфраструктуру. Автоматически ничего не менялось.'
      : 'Без установленной причины ничего не меняю.']);
  }

  if (result.ok === true) {
    if (activation.status === 'recorded-awaiting-recurrence') {
      return out(['Записано правило-кандидат для навыка ' + skill + ':', text,
        'Навык пока не изменён: правило будет внедрено, когда та же проблема повторится.']);
    }
    if (activation.status === 'activated') {
      return out(['Проблема повторилась: правило добавлено в навык ' + skill + '.', 'Правило: ' + text,
        'Прошло ревью DNA и независимого ревьюера, принято по гранту.' + (proposalId ? ' Proposal: ' + proposalId : '')]);
    }
    if (activation.status === 'already-current') {
      return out(['Такое правило уже есть в навыке ' + skill + '. Навык не изменён.']);
    }
    return out(['Итог: ' + reasonText(activation.status) + '.']);
  }

  const why = reasonText(result.reason);
  if (result.stage === 'activation' && safeId(activation.recurrenceOf)) {
    const closed = Boolean(proposalId) && !RETRYABLE_REASONS.includes(result.reason);
    return out(['Повтор распознан, но правило не внедрено: ' + why + '.', 'Навык ' + skill + ' не изменён.',
      closed
        ? 'Эти два инцидента закрыты; для новой попытки нужны новые инциденты.'
        : 'Инциденты остаются открытыми: следующий инцидент об этой проблеме повторит попытку.']);
  }
  if (verdict) return out(['Правило не записано: ' + why + '. Навыки не изменены.']);
  if (result.stage === 'activation-preflight') {
    return 'DNA Light: инцидент не обработан: ' + why + '. Расследование не запускалось, ничего не изменено.';
  }
  return 'DNA Light: инцидент не обработан: ' + why + '. Ничего не изменено.';
}

/** Notice for a finished enforcement run. */
function renderEnforcementNotice({ id, plan, reason, backupDir }) {
  if (!plan) return 'DNA Light: принуждение ' + id + ' не запущено: ' + reasonText(reason) + '.';
  const report = plan.report;
  if (plan.status === 'failed' || !report) {
    return 'DNA Light: принуждение ' + id + ' не выполнено: ' + reasonText(plan.reason) +
      '. Резервные копии (если были): ' + backupDir;
  }
  return [
    'DNA Light: принуждение ' + id + (report.done ? ' выполнено.' : ' не выполнено: OpenCode ничего не менял.'),
    'Правило: «' + oneLine(plan.quote) + '»',
    report.summary,
    ...report.changes.map(change => '• ' + change.path + ': ' + change.what),
    report.verification ? 'Проверка: ' + report.verification : '',
    report.rollback ? 'Откат: ' + report.rollback : '',
    'Резервные копии: ' + backupDir,
  ].filter(Boolean).join('\n');
}

module.exports = { renderNotice, renderEnforcementNotice };
