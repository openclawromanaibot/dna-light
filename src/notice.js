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
  'claude-timeout': 'Claude не уложился во время',
  'claude-start-failed': 'не удалось запустить Claude',
  'claude-failed': 'Claude не ответил: проверьте вход и лимит подписки',
  'invalid-review': 'Claude вернул ответ не по формату',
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

const NOT_STARTED_TEXT = Object.freeze({
  'marker-not-first': 'слово «инцидент» стоит не в начале строки. Если это инцидент, отправьте его ещё раз, ' +
    'начав с «инцидент:». Если просто упоминание, ничего делать не нужно.',
  'turn-not-finished': 'не дождался завершённого ответа агента на это сообщение. Если агент ещё закончит, ' +
    'разбор начнётся сам. Если нет, отправьте инцидент ещё раз.',
  'runtime-log-unavailable': 'в завершённом ответе агента нет данных для разбора. Отправьте инцидент ещё раз.',
});

/** Tell the owner that a message with the incident marker did not start an investigation. */
const renderNotStarted = reason => '⚠️ DNA: разбор инцидента не начат — ' + (NOT_STARTED_TEXT[reason] ?? reasonText(reason));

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

const ADVICE_HEAD = Object.freeze({
  approve: '🟢 Claude проверил: советую одобрить.',
  reject: '🔴 Claude проверил: советую отклонить.',
  unsure: '🟡 Claude не смог подтвердить причину, решайте сами.',
});

/** The reviewer's advice under a plan; nothing when no reviewer is configured. */
const reviewLines = review => {
  if (!review) return [];
  if (!ADVICE_HEAD[review.advice]) return ['', '⚪ Claude план не проверил: ' + reasonText(review.failure) + '. Решайте сами.'];
  return ['', ADVICE_HEAD[review.advice], clipped(review.reason, 400),
    review.risk ? '⚠️ Необратимое или внешнее действие: ' + clipped(review.risk, 250) : ''].filter((line, i) => i === 0 || line);
};

/**
 * A remedy plan for the owner, with Approve and Reject buttons.
 * @param {{plan:any, verdict?:any}} input plan record (status awaiting-owner or closed)
 * @returns {{text:string, presentation?:object}}
 */
function renderPlanNotice({ plan, verdict }) {
  const current = plan.current ?? {};
  const revision = plan.revisions.length;
  const head = revision
    ? [(plan.revisions[revision - 1].by === 'claude' ? '🔁 DNA: новый план с учётом замечаний Claude ('
      : '🔁 DNA: новый план с учётом вашего ответа (') + (revision + 1) + ' из 3)']
    : ['🧬 DNA: инцидент разобран', HEAD[verdict?.verdict] ?? (plan.kind === 'enforce' ? HEAD['rule-violated'] : HEAD.defect)];
  const lines = [...head, clipped(current.problem, 300)];
  if (current.cause) lines.push('Причина: ' + clipped(current.cause, 300));
  if (current.kind === 'none') {
    return { text: [...lines, '', 'ℹ️ Делать ничего не нужно. Инцидент закрыт.'].join('\n') };
  }
  lines.push('', '🛠 План:', ...current.plan.map((step, index) => (index + 1) + '. ' + clipped(step, 300)));
  if (current.check) lines.push('✔️ Проверка: ' + clipped(current.check, 300));
  if (current.rollback) lines.push('↩️ Откат: ' + clipped(current.rollback, 300));
  lines.push(...reviewLines(plan.review));
  const id = safeId(plan.id);
  return {
    text: lines.join('\n'),
    presentation: { blocks: [{ type: 'buttons', buttons: [
      { label: '✅ Одобрить', action: { type: 'callback', value: CALLBACK + ':ok:' + id }, style: 'success' },
      { label: '❌ Отклонить', action: { type: 'callback', value: CALLBACK + ':no:' + id }, style: 'danger' },
    ] }] },
  };
}

/** A plan Claude approved itself: what is being done and why, without buttons. */
function renderAutoApproval({ plan, verdict }) {
  const current = plan.current ?? {};
  return ['🧬 DNA: инцидент разобран', HEAD[verdict?.verdict] ?? (plan.kind === 'enforce' ? HEAD['rule-violated'] : HEAD.defect),
    clipped(current.problem, 300), current.cause ? 'Причина: ' + clipped(current.cause, 300) : '', '',
    '🟢 Claude проверил план и одобрил его сам: опасных шагов нет.', clipped(plan.review?.reason, 400),
    '🚀 Выполняю, отчёт пришлю сюда. От вас ничего не нужно.'].filter((line, i) => i === 4 || line).join('\n');
}

const dayMonth = iso => {
  const date = new Date(iso ?? '');
  return Number.isNaN(date.getTime()) ? '' : ' (' + date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) + ')';
};

/** Whole sentences that fit the limit; a single longer sentence is cut. */
const brief = (value, limit) => {
  const text = oneLine(value);
  if (text.length <= limit) return text;
  const end = Math.max(...['. ', '! ', '? '].map(mark => text.lastIndexOf(mark, limit - 1)));
  return end > 0 ? text.slice(0, end + 1) : clipped(text, limit);
};

/** The backstory of a remedy: what was wrong, what was done, what is seen now. */
const story = (item, now) => {
  const note = brief(now, 220);
  const done = brief(item.summary, 180);
  const problem = brief(item.problem, 180);
  return ['', problem ? '📖 Что было' + dayMonth(item.at) + ': ' + problem : '',
    done ? '🛠 Что сделали: ' + done : '', note ? '👀 Что сейчас: ' + note : ''].filter((line, i) => i === 0 || line);
};

/** What a button result is about, on its own line: next to the verb a problem reads as its result. */
const about = (item, id) => '📖 ' + (item?.problem ? 'Что было: ' + brief(item.problem, 180) : 'Запись: ' + safeId(id));

/** Notice for a finished apply run. Plain Russian; commands and paths stay in actions.json. */
function renderActionNotice({ id, plan, reason }) {
  const what = plan?.kind === 'enforce' ? 'ограничение' : 'исправление';
  if (!plan) return '⚠️ DNA: исправление ' + safeId(id) + ' не запущено — ' + reasonText(reason) + '.';
  const report = plan.report;
  const problem = clipped(plan.current?.problem, 250);
  const was = problem ? '📖 Что было: ' + problem : '';
  if (plan.status === 'failed' || !report) {
    return ['⚠️ DNA: ' + what + ' не выполнено — ' + reasonText(plan.reason) + '. Изменения откатываются из копий.', was]
      .filter(Boolean).join('\n');
  }
  const head = !report.done ? '⚠️ DNA: ' + what + ' не выполнено.'
    : report.fixedLive ? '✅ DNA: ' + what + ' готово, сбой устранён.'
      : '⏳ DNA: ' + what + ' подготовлено, но сбой ещё не устранён.';
  return [
    head, was,
    report.summary ? '🛠 Что сделали: ' + clipped(report.summary, 400) : '',
    report.pr ? '🔗 PR открыт, ждёт ревью: ' + report.pr : '',
    report.done && report.rollback ? '↩️ Откат: ' + clipped(report.rollback, 300) : '',
  ].filter(Boolean).join('\n');
}

const buttons = (...items) => ({ blocks: [{ type: 'buttons', buttons: items.map(([label, op, id, style]) =>
  ({ label, action: { type: 'callback', value: CALLBACK + ':' + op + ':' + safeId(id) }, style })) }] });

const megabytes = bytes => (bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0);

/**
 * Notices of the daily check and the weekly cleanup.
 * @param {{type:'fixed'|'lost'|'dropped'|'review'|'cleanup', item?:any, summary?:string, count?:number, bytes?:number}} event
 * @returns {{text:string, presentation?:object}}
 */
function renderMaintenanceNotice(event) {
  const item = event.item ?? {};
  const id = safeId(item.id);
  const what = item.kind === 'enforce' ? 'ограничение' : 'исправление';
  const out = (...lines) => lines.flat().join('\n');
  switch (event.type) {
    case 'fixed':
      return { text: out('✅ DNA: ' + what + ' заработало.', story(item, event.summary), '',
        'От вас ничего не нужно. Через неделю спрошу, оставить ли его.') };
    case 'lost': {
      const forget = ['🗑 Забыть', 'drop', id, 'danger'];
      const forgetText = '🗑 Забыть — больше не проверять, в системе ничего не изменится.';
      const head = ['⚠️ DNA: ' + what + ' перестало действовать, старый сбой мог вернуться.', story(item, event.summary), ''];
      // Without a recorded change there is nothing to put back: the button would do nothing.
      if (!item.changes?.length && !item.pr) {
        return {
          text: out(...head, 'Повторить нечего: в прошлый раз в системе ничего не меняли.',
            'Если сбой мешает, опишите его сообщением, которое начинается с «инцидент:».', forgetText),
          presentation: buttons(forget),
        };
      }
      return {
        text: out(...head, '🔁 Вернуть — сделать то же исправление ещё раз.', forgetText),
        presentation: buttons(['🔁 Вернуть', 'redo', id, 'success'], forget),
      };
    }
    case 'dropped':
      return { text: out('🗑 DNA: ' + what + ' отменено, его PR закрыли без слияния. Больше не слежу.',
        story(item, event.summary)) };
    case 'review':
      return item.status === 'pending' ? {
        text: out('🗓 DNA: ' + what + ' неделю ждёт и ещё не действует.', story(item, item.lastNote), '',
          '⏳ Ждать — спрошу снова через неделю.', '🗑 Отменить — убрать то, что уже подготовлено.'),
        presentation: buttons(['⏳ Ждать', 'keep', id, 'primary'], ['🗑 Отменить', 'undo', id, 'danger']),
      } : {
        text: out('🗓 DNA: ' + what + ' работает уже неделю. Оставить?', story(item, item.lastNote), '',
          '✅ Оставить — насовсем.', '↩️ Откатить — вернуть как было до него.'),
        presentation: buttons(['✅ Оставить', 'keep', id, 'success'], ['↩️ Откатить', 'undo', id, 'danger']),
      };
    case 'cleanup':
      return { text: '🧹 DNA: недельная уборка — удалено ' + event.count +
        ' (старые копии, черновики запусков, отменённые исправления), освобождено ' + megabytes(event.bytes ?? 0) + ' МБ.' };
    default:
      return { text: '' };
  }
}

/** Reply to Keep / Undo / Redo / Forget on a registry entry. */
function renderRegistryResult({ op, id, result }) {
  const was = about(result.item, id);
  const noun = result.item?.kind === 'enforce' ? 'ограничение' : 'исправление';
  if (!result.ok) {
    if (result.reason === 'action-busy') return '⏳ DNA: сейчас идёт другое изменение — нажмите позже.';
    if (result.item === null || result.item === undefined) return 'ℹ️ DNA: запись ' + safeId(id) + ' не найдена.';
    if ((op === 'undo' || op === 'redo') && result.reason !== 'not-waiting') {
      return '⚠️ DNA: ' + (op === 'undo' ? 'откат' : 'повтор') + ' не выполнен — ' + reasonText(result.reason) +
        '. Ничего не менял.\n' + was;
    }
    return 'ℹ️ DNA: ' + noun + ' уже не ждёт решения.\n' + was;
  }
  if (op === 'keep') return result.item?.status === 'active' ? '✅ Оставлено насовсем. Ежедневная проверка продолжится.'
    : '⏳ Жду ещё неделю.';
  if (op === 'drop') return '🗑 Снято с учёта. Ничего не менял.';
  if (op === 'undo') {
    return (result.done ? '↩️ DNA: ' + noun + ' откачено.' : '⚠️ DNA: откат не завершён.') + '\n' + was +
      (result.summary ? '\n🛠 Что сделали: ' + clipped(result.summary, 400) : '');
  }
  const head = !result.done ? '⚠️ DNA: повтор не выполнен.'
    : result.fixedLive ? '✅ DNA: ' + noun + ' снова действует.' : '⏳ DNA: ' + noun + ' подготовлено, но ещё не действует.';
  return [head, was, result.summary ? '🛠 Что сделали: ' + clipped(result.summary, 400) : '', result.pr ? '🔗 PR открыт, ждёт ревью: ' + result.pr : '']
    .filter(Boolean).join('\n');
}

module.exports = { renderNotice, renderNotStarted, renderPlanNotice, renderAutoApproval, renderActionNotice, renderMaintenanceNotice, renderRegistryResult,
  CALLBACK };
