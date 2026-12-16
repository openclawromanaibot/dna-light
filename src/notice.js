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
  'standing-policy-not-enabled': 'постоянная политика DNA (общий лимит вызовов) выключена',
  'investigation-failed': 'расследование не удалось',
  'opencode-timeout': 'OpenCode не уложился во время',
  'opencode-start-failed': 'не удалось запустить OpenCode',
  'opencode-failed': 'OpenCode завершился с ошибкой',
  'opencode-no-answer': 'OpenCode не дал ответа',
  'invalid-investigation-output': 'следователь вернул ответ не по формату',
  'action-store-unavailable': 'хранилище планов действий недоступно',
  'action-busy': 'уже выполняется другое действие',
  'unknown-plan': 'план не найден',
  'invalid-plan': 'OpenCode вернул план не по формату',
  'invalid-apply-report': 'OpenCode вернул отчёт не по формату',
  'revisions-exhausted': 'три плана отклонены',
  'invalid-enforcement-report': 'OpenCode вернул отчёт не по формату',
});

const reasonText = reason => {
  const code = typeof reason === 'string' && /^[a-z0-9-]{1,80}$/.test(reason) ? reason : 'unknown';
  return REASON_TEXT[code] ? REASON_TEXT[code] + ' (' + code + ')' : code;
};

const oneLine = value => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '').slice(0, 600);
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(value) ? value : '';

const HEAD = Object.freeze({
  'rule-violated': '🚫 Агент нарушил своё же правило.',
  'missing-rule': '📝 Нужного правила у агента не было.',
  defect: '🛠 Сбой в коде или настройках, а не в поведении агента.',
  unclear: '🤷 Причину установить не удалось.',
});

const clipped = (value, limit) => {
  const text = oneLine(value);
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
};

/** Verdict line plus the plain explanation for the owner. */
const findings = verdict => {
  if (!verdict || typeof verdict !== 'object') return [];
  return [HEAD[verdict.verdict] ?? '🔍 Расследование завершено.',
    clipped(verdict.owner || verdict.summary, 300)].filter(Boolean);
};

/**
 * Render the short owner-facing notice for one finished incident run.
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
  const text = clipped(rule.instruction, 300);
  const action = clipped(verdict?.action, 300);
  const activation = result.activation && typeof result.activation === 'object' ? result.activation : {};
  const out = lines => ['🧬 DNA: инцидент разобран', ...head, '', ...lines].join('\n');

  if (result.stage === 'action-proposed') {
    // Reached only when planning failed; a ready plan is rendered by renderPlanNotice.
    return out(['⚠️ Не удалось подготовить план исправления: ' + reasonText(result.planReason) + '.',
      'Ничего не менял. Отметьте инцидент снова, чтобы повторить.']);
  }
  if (result.stage === 'reported') {
    return out(['👉 ' + (action || 'Если повторится, отметьте инцидент снова и опишите, что ожидали.'),
      'Ничего не менял.']);
  }

  if (result.ok === true) {
    if (activation.status === 'recorded-awaiting-recurrence') {
      return out(['📌 Записал правило для навыка ' + skill + ': «' + text + '»',
        'Внесу его в навык, если проблема повторится.']);
    }
    if (activation.status === 'activated') {
      return out(['✅ Проблема повторилась — правило добавлено в навык ' + skill + ': «' + text + '»',
        'Прошло ревью DNA и независимого ревьюера.']);
    }
    if (activation.status === 'already-current') {
      return out(['ℹ️ Такое правило уже есть в навыке ' + skill + '. Ничего не менял.']);
    }
    return out(['Итог: ' + reasonText(activation.status) + '.']);
  }

  const why = reasonText(result.reason);
  if (result.stage === 'activation' && safeId(activation.recurrenceOf)) {
    const closed = Boolean(safeId(activation.proposalId)) && !RETRYABLE_REASONS.includes(result.reason);
    return out(['⚠️ Повтор распознан, но правило не внесено: ' + why + '.',
      closed ? 'Для новой попытки нужны новые инциденты.' : 'Следующий такой инцидент повторит попытку.']);
  }
  if (verdict) return out(['⚠️ Правило не записано: ' + why + '. Ничего не менял.']);
  return '⚠️ DNA: инцидент не разобран — ' + why + '. Ничего не менял.';
}

const CALLBACK = 'dnalight';

/**
 * A remedy plan for the owner, with Approve and Reject buttons.
 * @param {{plan:any, verdict?:any}} input plan record (status awaiting-owner or closed)
 * @returns {{text:string, presentation?:object}}
 */
function renderPlanNotice({ plan, verdict }) {
  const current = plan.current ?? {};
  const revision = plan.revisions.length;
  const head = revision
    ? ['🔁 DNA: новый план с учётом вашего ответа (' + (revision + 1) + ' из 3)']
    : ['🧬 DNA: инцидент разобран', HEAD[verdict?.verdict] ?? (plan.kind === 'enforce' ? HEAD['rule-violated'] : HEAD.defect)];
  const lines = [...head, clipped(current.problem, 300)];
  if (current.cause) lines.push('Причина: ' + clipped(current.cause, 300));
  if (current.kind === 'none') {
    return { text: [...lines, '', 'ℹ️ Делать ничего не нужно. Инцидент закрыт.'].join('\n') };
  }
  lines.push('', '🛠 План:', ...current.plan.map((step, index) => (index + 1) + '. ' + clipped(step, 300)));
  if (current.check) lines.push('✔️ Проверка: ' + clipped(current.check, 300));
  if (current.rollback) lines.push('↩️ Откат: ' + clipped(current.rollback, 300));
  const id = safeId(plan.id);
  return {
    text: lines.join('\n'),
    presentation: { blocks: [{ type: 'buttons', buttons: [
      { label: '✅ Одобрить', action: { type: 'callback', value: CALLBACK + ':ok:' + id }, style: 'success' },
      { label: '❌ Отклонить', action: { type: 'callback', value: CALLBACK + ':no:' + id }, style: 'danger' },
    ] }] },
  };
}

/** Notice for a finished apply run. Plain Russian; commands and paths stay in actions.json. */
function renderActionNotice({ id, plan, reason }) {
  const what = plan?.kind === 'enforce' ? 'Ограничение ' : 'Исправление ';
  if (!plan) return '⚠️ DNA: ' + what.toLowerCase() + id + ' не запущено — ' + reasonText(reason) + '.';
  const report = plan.report;
  if (plan.status === 'failed' || !report) {
    return '⚠️ DNA: ' + what.toLowerCase() + id + ' не выполнено — ' + reasonText(plan.reason) + '. Изменения откатываются из копий.';
  }
  const head = !report.done ? '⚠️ DNA: ' + what + id + ' не выполнено.'
    : report.fixedLive ? '✅ DNA: ' + what + id + ' готово, сбой устранён.'
      : '⏳ DNA: ' + what + id + ' подготовлено, но сбой ещё не устранён.';
  return [
    head,
    clipped(report.summary, 400),
    report.pr ? '🔗 PR открыт, ждёт ревью: ' + report.pr : '',
    report.done && report.rollback ? '↩️ Откат: ' + clipped(report.rollback, 300) : '',
  ].filter(Boolean).join('\n');
}

module.exports = { renderNotice, renderPlanNotice, renderActionNotice, CALLBACK };
