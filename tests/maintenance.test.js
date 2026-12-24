'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMaintenance, parseVerify, removeTree } = require('../src/maintenance');
const { createLock } = require('../src/actions');
const { readRegistry, writeRegistry } = require('../src/registry');
const { renderMaintenanceNotice, renderRegistryResult } = require('../src/notice');

const DAY = 24 * 60 * 60 * 1000;
const start = new Date(2026, 11, 16, 11, 0, 0).getTime(); // local 11:00

const entry = (id, patch = {}) => ({
  id, kind: 'fix', at: new Date(start).toISOString(), status: 'active', fixedLive: true, sessionKey: 'agent:main:main',
  problem: 'Кнопка не записывала решение.', changes: [{ path: 'openclaw.json', what: 'hooks path' }], pr: '',
  rollback: 'Restore openclaw.json from backup.', backupDir: '', check: 'Нажать кнопку.', summary: 'Путь к хукам возвращён.',
  plan: { kind: 'fix', problem: 'p', cause: 'c', plan: ['step'], check: 'k', rollback: 'r', details: 'd' },
  incident: { kind: 'fix', file: '', quote: '', summary: 's', cause: 'c', facts: [], action: '' },
  reviewBy: '2026-12-23', ...patch,
});

const setup = ({ items = [], answers = () => ({ state: 'fixed', summary: 'Работает.' }) } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-mnt-'));
  const storeDir = path.join(root, 'ws', 'state', 'dna-light');
  fs.mkdirSync(storeDir, { recursive: true });
  writeRegistry(storeDir, { version: 1, items });
  let clock = start;
  const runs = [];
  const probes = [];
  const lock = createLock();
  const sweeps = [];
  const maintenance = createMaintenance({
    agentId: 'main', homeDir: root, now: () => clock, storeDir: () => storeDir,
    actions: { lock, sweep: () => { sweeps.push(clock); return 0; } },
    probe: async input => { probes.push(input); return '### `openclaw hooks list`\nHooks (6/6 ready)'; },
    runOpenCode: async input => { runs.push(input); return { ok: true, text: JSON.stringify(answers(input)) }; },
    pluginDir: path.join(root, '.openclaw', 'dist', 'v0.1.0-dna-light-cccccccc', 'plugins', 'dna-light'),
  });
  return { root, storeDir, maintenance, runs, probes, lock, sweeps, setClock: value => { clock = value; },
    items: () => readRegistry(storeDir).items, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
};

test('verify output is parsed strictly', () => {
  assert.deepEqual(parseVerify('{"state":"lost","summary":"Хук пропал."}'), { state: 'lost', summary: 'Хук пропал.' });
  assert.equal(parseVerify('{"state":"maybe"}'), null);
  assert.equal(parseVerify('no json'), null);
});

test('daily check: read-only verify per remedy, with what the live system reports', async () => {
  const { maintenance, runs, probes, storeDir, sweeps, items, cleanup } = setup({ items: [
    entry('aaaaaaaa', { status: 'pending', fixedLive: false, pr: 'https://github.com/o/r/pull/7' }),
    entry('bbbbbbbb'),
    entry('cccccccc', { status: 'withdrawn' }),
  ], answers: input => input.title === 'dna-verify-aaaaaaaa' ? { state: 'fixed', summary: 'PR слит, кнопка работает.' }
    : { state: 'lost', summary: 'Хуки снова не загружены.' } });
  try {
    const events = await maintenance.daily(storeDir);
    assert.equal(sweeps.length, 1);
    assert.deepEqual(probes, [{ prs: ['https://github.com/o/r/pull/7'] }]);
    assert.deepEqual(runs.map(run => run.title), ['dna-verify-aaaaaaaa', 'dna-verify-bbbbbbbb', 'dna-verify-bbbbbbbb']);
    assert.notEqual(runs[1].workDir, runs[2].workDir, 'the first check keeps its evidence');
    assert.match(runs[2].task, /Confirm before the owner is told[\s\S]*Хуки снова не загружены\./);
    for (const run of runs) {
      assert.equal(run.config.permission.shell, 'deny');
      assert.equal(run.config.permission.edit, 'deny');
      assert.equal(run.auto, undefined);
      assert.match(run.task, /phase: verify/);
      assert.match(run.task, /Hooks \(6\/6 ready\)/);
    }
    assert.deepEqual(events.map(event => [event.type, event.item.id]), [['fixed', 'aaaaaaaa'], ['lost', 'bbbbbbbb']]);
    const [a, b, c] = items();
    assert.equal(a.status, 'active');
    assert.equal(a.fixedLive, true);
    assert.equal(a.reviewBy, '2026-12-23');
    assert.equal(b.status, 'lost');
    assert.equal(c.status, 'withdrawn');

    const lost = renderMaintenanceNotice(events[1]);
    assert.equal(lost.text, ['⚠️ DNA: исправление перестало действовать, старый сбой мог вернуться.', '',
      '📖 Что было (16 декабря): Кнопка не записывала решение.', '🛠 Что сделали: Путь к хукам возвращён.',
      '👀 Что сейчас: Хуки снова не загружены.', '', '🔁 Вернуть — сделать то же исправление ещё раз.',
      '🗑 Забыть — больше не проверять, в системе ничего не изменится.'].join('\n'));
    assert.deepEqual(lost.presentation.blocks[0].buttons.map(button => button.action.value),
      ['dnalight:redo:bbbbbbbb', 'dnalight:drop:bbbbbbbb']);
  } finally {
    cleanup();
  }
});

test('lost needs a second check to agree, and a check is told what the previous one saw', async () => {
  const seen = { lastCheck: '2026-12-15T08:00:00.000Z', lastState: 'fixed', lastNote: 'Письма под вакансии.' };
  let answers = [{ state: 'lost', summary: 'Было без письма.' }, { state: 'fixed', summary: 'Другая причина.' }];
  const { maintenance, runs, storeDir, items, cleanup } = setup({ items: [entry('aaaaaaaa', seen)], answers: () => answers.shift() });
  try {
    assert.deepEqual(await maintenance.daily(storeDir), []);
    assert.match(runs[0].task, /## Previous check\n2026-12-15T08:00:00\.000Z: \*\*fixed\*\*\. Письма под вакансии\./);
    assert.doesNotMatch(runs[0].task, /Confirm before/);
    assert.deepEqual([items()[0].status, items()[0].lastState, items()[0].lastNote], ['active', 'fixed', 'Другая причина.']);

    answers = [{ state: 'lost', summary: 'Снова.' }, { nope: 1 }];
    assert.deepEqual(await maintenance.daily(storeDir), [], 'no confirmation, no alarm');
    assert.equal(items()[0].status, 'active');
  } finally {
    cleanup();
  }
});

test('an active remedy reported as pending needs the second check too', async () => {
  let answers = [];
  const { maintenance, runs, storeDir, items, cleanup } = setup({ items: [entry('aaaaaaaa')], answers: () => answers.shift() });
  try {
    answers = [{ state: 'pending', summary: 'Ещё не видно.' }, { state: 'fixed', summary: 'Работает.' }];
    assert.deepEqual(await maintenance.daily(storeDir), []);
    assert.equal(runs.length, 2);
    assert.equal(items()[0].status, 'active');
    assert.match(runs[1].task, /cannot prove it, the answer is `fixed`/);

    answers = [{ state: 'lost', summary: 'Пропало.' }, { state: 'pending', summary: 'Не выкачено.' }];
    assert.deepEqual((await maintenance.daily(storeDir)).map(event => event.type), ['lost'], 'both say it is not in effect');
  } finally {
    cleanup();
  }
});

test('an unproven alarm leaves a pending remedy pending, it never reports success', async () => {
  const answers = [{ state: 'lost', summary: 'Не видно.' }, { state: 'pending', summary: 'PR ждёт ревью.' }];
  const { maintenance, runs, storeDir, items, cleanup } = setup({ items: [entry('aaaaaaaa', { status: 'pending' })], answers: () => answers.shift() });
  try {
    assert.deepEqual(await maintenance.daily(storeDir), []);
    assert.match(runs[1].task, /cannot prove it, the answer is `pending`/);
    assert.equal(items()[0].status, 'pending');
  } finally {
    cleanup();
  }
});

test('a pending remedy still waiting is checked once and raises nothing', async () => {
  const { maintenance, runs, storeDir, items, cleanup } = setup({ items: [entry('aaaaaaaa', { status: 'pending' })],
    answers: () => ({ state: 'pending', summary: 'PR ждёт ревью.' }) });
  try {
    assert.deepEqual(await maintenance.daily(storeDir), []);
    assert.equal(runs.length, 1);
    assert.equal(items()[0].status, 'pending');
  } finally {
    cleanup();
  }
});

test('an unusable check does not erase the last usable one', async () => {
  let answers = [{ state: 'fixed', summary: 'Письма созданы.' }];
  const { maintenance, runs, storeDir, items, cleanup } = setup({ items: [entry('aaaaaaaa')], answers: () => answers.shift() });
  try {
    await maintenance.daily(storeDir);
    answers = [{ nope: 1 }, { state: 'fixed', summary: 'Работает.' }];
    await maintenance.daily(storeDir);
    assert.equal(items()[0].lastState, 'unknown');
    await maintenance.daily(storeDir);
    assert.match(runs[2].task, /## Previous check\n[^\n]*\*\*fixed\*\*\. Письма созданы\./);
  } finally {
    cleanup();
  }
});

test('button results say what happened to the remedy, not to the fault', () => {
  const item = entry('aaaaaaaa');
  assert.equal(renderRegistryResult({ op: 'redo', id: 'aaaaaaaa', result: { ok: true, done: true, fixedLive: true, summary: 'Путь на месте.', item } }),
    '✅ DNA: исправление снова действует.\n📖 Что было: Кнопка не записывала решение.\n🛠 Что сделали: Путь на месте.');
  assert.equal(renderRegistryResult({ op: 'undo', id: 'aaaaaaaa', result: { ok: true, done: true, summary: '', item } }),
    '↩️ DNA: исправление откачено.\n📖 Что было: Кнопка не записывала решение.');
  assert.doesNotMatch(renderMaintenanceNotice({ type: 'fixed', item: { id: 'aaaaaaaa' }, summary: '' }).text, /Что было/);
});

test('a lost remedy that changed nothing offers no Return button', () => {
  const lost = renderMaintenanceNotice({ type: 'lost', item: entry('aaaaaaaa', { changes: [] }), summary: 'Письма нет.' });
  assert.deepEqual(lost.presentation.blocks[0].buttons.map(button => button.action.value), ['dnalight:drop:aaaaaaaa']);
  assert.match(lost.text, /Повторить нечего/);
  assert.doesNotMatch(lost.text, /Вернуть|aaaaaaaa/);
});

test('the backstory keeps whole sentences and stays short', () => {
  const long = 'Первое предложение. ' + 'Очень длинное второе предложение '.repeat(10) + '.';
  const { text } = renderMaintenanceNotice({ type: 'fixed', item: entry('aaaaaaaa', { problem: long, summary: 'я'.repeat(400) }), summary: long });
  assert.match(text, /Что было \(16 декабря\): Первое предложение\.\n/);
  assert.match(text, /Что сделали: я{179}…\n/);
  assert.match(text, /Что сейчас: Первое предложение\.\n/);
});

test('a closed pull request drops the remedy; an unparseable check changes nothing', async () => {
  const { maintenance, storeDir, items, cleanup } = setup({ items: [
    entry('aaaaaaaa', { status: 'pending', pr: 'https://github.com/o/r/pull/7' }), entry('bbbbbbbb'),
  ], answers: input => input.title === 'dna-verify-aaaaaaaa' ? { state: 'dropped', summary: 'PR закрыт.' } : { nope: 1 } });
  try {
    const events = await maintenance.daily(storeDir);
    assert.deepEqual(events.map(event => event.type), ['dropped']);
    assert.equal(items()[0].status, 'removed');
    assert.equal(items()[1].status, 'active');
    assert.equal(items()[1].lastState, 'unknown');
    assert.match(renderMaintenanceNotice(events[0]).text, /исправление отменено, его PR закрыли без слияния[\s\S]*Кнопка не записывала решение/);
  } finally {
    cleanup();
  }
});

test('a week after it took effect the owner is asked once: keep or undo', async () => {
  const { maintenance, storeDir, setClock, items, cleanup } = setup({ items: [
    entry('aaaaaaaa'), entry('bbbbbbbb', { status: 'pending', reviewBy: '2026-12-23' }),
  ], answers: input => input.title === 'dna-verify-bbbbbbbb' ? { state: 'pending', summary: 'PR ждёт ревью.' }
    : { state: 'fixed', summary: 'Работает.' } });
  try {
    assert.deepEqual((await maintenance.daily(storeDir)).filter(event => event.type === 'review'), []);
    setClock(start + 7 * DAY);
    const reviews = (await maintenance.daily(storeDir)).filter(event => event.type === 'review');
    assert.deepEqual(reviews.map(event => event.item.id), ['aaaaaaaa', 'bbbbbbbb']);
    assert.deepEqual((await maintenance.daily(storeDir)).filter(event => event.type === 'review'), []);

    const active = renderMaintenanceNotice(reviews[0]);
    assert.match(active.text, /работает уже неделю\. Оставить\?[\s\S]*Что было \(16 декабря\)[\s\S]*Откатить — вернуть как было/);
    assert.deepEqual(active.presentation.blocks[0].buttons.map(button => button.action.value),
      ['dnalight:keep:aaaaaaaa', 'dnalight:undo:aaaaaaaa']);
    assert.match(renderMaintenanceNotice(reviews[1]).text, /неделю ждёт/);

    assert.equal(maintenance.keep('aaaaaaaa').item.reviewBy, null);
    assert.equal(maintenance.keep('bbbbbbbb').item.reviewBy, '2026-12-30');
    assert.equal(items()[0].status, 'active');
    assert.equal(maintenance.keep('cccccccc').ok, false);
  } finally {
    cleanup();
  }
});

test('undo runs the rollback phase under the shared lock; redo reapplies the approved plan', async () => {
  const { maintenance, runs, lock, items, cleanup } = setup({ items: [entry('aaaaaaaa'), entry('bbbbbbbb', { status: 'lost', lastKnown: { state: 'pending', at: 'x', note: '' } })],
    answers: input => input.title.startsWith('dna-rollback-') ? { done: true, summary: 'Конфиг возвращён.' }
      : { done: true, fixed_live: true, summary: 'Путь снова на месте.', rollback_steps: 'restore', changes: [] } });
  try {
    lock.take('zzzzzzzz');
    assert.equal((await maintenance.undo('aaaaaaaa')).reason, 'action-busy');
    lock.release('zzzzzzzz');

    const undone = await maintenance.undo('aaaaaaaa');
    assert.equal(undone.done, true);
    assert.equal(runs[0].auto, true);
    assert.match(runs[0].task, /phase: rollback/);
    assert.match(runs[0].task, /Restore openclaw\.json/);
    assert.equal(items()[0].status, 'removed');
    assert.equal(lock.busy(), false);
    assert.match(renderRegistryResult({ op: 'undo', id: 'aaaaaaaa', result: undone }), /откачено/);

    assert.equal((await maintenance.redo('aaaaaaaa')).reason, 'not-redoable');
    const redone = await maintenance.redo('bbbbbbbb');
    assert.equal(redone.fixedLive, true);
    assert.match(runs[1].task, /phase: apply/);
    assert.match(runs[1].task, /"plan":\["step"\]/);
    assert.equal(items()[1].status, 'active');
    assert.equal(items()[1].lastKnown, null, 'a check from before the redo no longer counts');
    assert.equal(items()[1].reviewBy, '2026-12-23');
    assert.match(renderRegistryResult({ op: 'redo', id: 'bbbbbbbb', result: redone }), /снова действует/);

    assert.equal(maintenance.forget('bbbbbbbb').ok, false);
  } finally {
    cleanup();
  }
});

test('weekly cleanup removes only what nothing needs', () => {
  const { root, storeDir, maintenance, lock, items, setClock, cleanup } = setup({ items: [
    entry('aaaaaaaa'), entry('bbbbbbbb', { status: 'removed', removedAt: new Date(start - 8 * DAY).toISOString() }),
    entry('cccccccc', { status: 'removed', removedAt: new Date(start - DAY).toISOString() }),
  ] });
  const old = (target, age) => { const time = new Date(start - age); fs.utimesSync(target, time, time); };
  const dir = (...parts) => { const target = path.join(root, ...parts); fs.mkdirSync(target, { recursive: true }); return target; };
  const file = (target, bytes) => { fs.writeFileSync(target, Buffer.alloc(bytes)); return target; };
  try {
    setClock(start);
    // backups: needed by a live remedy, orphaned, orphaned but fresh, held by a running apply
    const backups = ['aaaaaaaa', 'bbbbbbbb', 'dddddddd', 'eeeeeeee'].map(id => dir('.openclaw', 'backups', 'dna-actions', id));
    file(path.join(backups[1], 'openclaw.json'), 1000);
    old(backups[0], 3 * DAY); old(backups[1], 3 * DAY); old(backups[3], 3 * DAY);
    lock.take('eeeeeeee');
    // work folders: old (with a junction to something that must survive), fresh
    const outside = dir('outside');
    file(path.join(outside, 'keep.txt'), 10);
    const oldWork = dir('ws', 'state', 'dna-light', 'opencode', 'apply-bbbbbbbb-0');
    fs.symlinkSync(outside, path.join(oldWork, 'node_modules'), 'junction');
    file(path.join(oldWork, 'output.jsonl'), 500);
    old(oldWork, 8 * DAY);
    const freshWork = dir('ws', 'state', 'dna-light', 'opencode', 'plan-aaaaaaaa-0');
    // builds: current, newest other, older
    dir('.openclaw', 'dist', 'v0.1.0-dna-light-cccccccc', 'plugins', 'dna-light');
    const previous = dir('.openclaw', 'dist', 'v0.1.0-dna-light-bbbbbbbb');
    const older = dir('.openclaw', 'dist', 'v0.1.0-dna-light-aaaaaaaa');
    const other = dir('.openclaw', 'dist', 'v0.6.2-dna-evolution-review-cb0d83e5');
    old(older, 5 * DAY); old(previous, 2 * DAY); old(other, 9 * DAY);
    // config copies: five, the newest three stay
    const copies = [1, 2, 3, 4, 5].map(age => {
      const target = file(path.join(root, '.openclaw', 'backups', 'openclaw.json.before-dna-light-' + age), 10);
      old(target, age * DAY);
      return target;
    });

    const result = maintenance.cleanup(storeDir);
    assert.deepEqual(items().map(item => item.id), ['aaaaaaaa', 'cccccccc']);
    assert.ok(fs.existsSync(backups[0]));
    assert.ok(!fs.existsSync(backups[1]));
    assert.ok(fs.existsSync(backups[2]));
    assert.ok(fs.existsSync(backups[3]));
    assert.ok(!fs.existsSync(oldWork));
    assert.ok(fs.existsSync(path.join(outside, 'keep.txt')), 'a junction target must survive');
    assert.ok(fs.existsSync(freshWork));
    assert.ok(fs.existsSync(previous));
    assert.ok(!fs.existsSync(older));
    assert.ok(fs.existsSync(other));
    assert.deepEqual(copies.map(target => fs.existsSync(target)), [true, true, true, false, false]);
    assert.equal(result.count, 1 + 1 + 1 + 1 + 2);
    assert.ok(result.bytes >= 1500);
    assert.match(renderMaintenanceNotice({ type: 'cleanup', ...result }).text, /недельная уборка — удалено 6/);
  } finally {
    cleanup();
  }
});

test('tick: the daily check once a day after the hour, the cleanup once a week', async () => {
  const { maintenance, runs, setClock, cleanup } = setup({ items: [entry('aaaaaaaa')] });
  try {
    setClock(new Date(2026, 11, 16, 9, 0).getTime());
    assert.deepEqual(await maintenance.tick(), []); // weekly ran (nothing to remove), daily waits for 10:00
    assert.equal(runs.length, 0);
    setClock(new Date(2026, 11, 16, 10, 5).getTime());
    await maintenance.tick();
    assert.equal(runs.length, 1);
    await maintenance.tick();
    assert.equal(runs.length, 1);
    setClock(new Date(2026, 11, 17, 10, 5).getTime());
    await maintenance.tick();
    assert.equal(runs.length, 2);
  } finally {
    cleanup();
  }
});

test('removeTree does not follow links', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-rm-'));
  try {
    const target = path.join(root, 'target');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'x'), 'x');
    const tree = path.join(root, 'tree');
    fs.mkdirSync(tree);
    fs.symlinkSync(target, path.join(tree, 'link'), 'junction');
    removeTree(tree);
    assert.ok(!fs.existsSync(tree));
    assert.ok(fs.existsSync(path.join(target, 'x')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
