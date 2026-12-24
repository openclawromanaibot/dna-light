'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenClawAdapter } = require('../src/openclaw-adapter');

const ownerMessage = 'incident: recurring timeout';
const instruction = 'Record the timeout and retry within the documented limit.';
const sourceContext = {
  agentId: 'main',
  channelId: 'telegram',
  senderId: '123',
  conversationId: 'telegram:123',
  messageId: 'message-1',
  sessionKey: 'agent:main:main',
};

const createApi = () => {
  const logs = [];
  let modelCalls = 0;
  let mutationAttempts = 0;
  const api = {
    runtime: {
      config: { current: () => ({ commands: { ownerAllowFrom: ['telegram:123'] } }) },
      llm: {
        complete: async request => {
          modelCalls += 1;
          assert.doesNotMatch(request.messages[0].content, /PRIOR HISTORY/);
          return { text: JSON.stringify({ instruction }), stopReason: 'stop' };
        },
      },
    },
    logger: { info: value => logs.push(value), warn: value => logs.push(value) },
  };
  return { api, logs, counts: () => ({ modelCalls, mutationAttempts }) };
};

test('stops a marked owner incident at the activation preflight without a model call', async () => {
  const { api, logs, counts } = createApi();
  const adapter = createOpenClawAdapter({ api, agentId: 'main' });

  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd({
    success: true,
    messages: [
      { role: 'user', content: ownerMessage },
      { role: 'assistant', content: 'I investigated the timeout.' },
    ],
  }, sourceContext);

  await adapter.waitForBackground();
  assert.deepEqual(counts(), { modelCalls: 0, mutationAttempts: 0 });
  assert.equal(logs.length, 2);
  assert.match(logs[0], /"ok":false/);
  assert.match(logs[0], /"stage":"activation-preflight"/);
  assert.match(logs[0], /"reason":"dna-lifecycle-unavailable"/);
  // No session-notice API in this fake runtime: the notice is reported as not sent.
  assert.match(logs[1], /dna-light incident notice: .*"status":"failed"/);
});

// Capture what the adapter hands to the core without running the core.
const recordingAnalyze = runs => async ({ event, host }) => {
  const identity = await host.authenticateOwner(event);
  const log = identity.ok ? await host.readRuntimeLog(identity.logRef) : null;
  runs.push({ content: event.content, identity, log });
  return { ok: false, stage: 'test', reason: 'recorded' };
};

test('passes the preceding turn and the report handling as context, not older history', async () => {
  const { api } = createApi();
  const runs = [];
  const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze: recordingAnalyze(runs) });

  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd({
    success: true,
    messages: [
      { role: 'user', content: 'OLDER HISTORY must not enter the prompt' },
      { role: 'assistant', content: 'OLDER REPLY must not enter the prompt' },
      { role: 'user', content: 'Please fetch the report' },
      { role: 'assistant', content: 'PRECEDING TURN: request timed out' },
      { role: 'user', content: ownerMessage },
      { role: 'assistant', content: 'REPORT HANDLING: acknowledged' },
    ],
  }, sourceContext);

  await adapter.waitForBackground();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].content, ownerMessage);
  assert.equal(runs[0].identity.ok, true);
  assert.match(runs[0].log, /Please fetch the report/);
  assert.match(runs[0].log, /PRECEDING TURN/);
  assert.match(runs[0].log, /REPORT HANDLING/);
  assert.doesNotMatch(runs[0].log, /OLDER/);
  assert.doesNotMatch(runs[0].log, /incident: recurring timeout/);
});

test('processes a redelivered owner message only once', async () => {
  const { api } = createApi();
  const runs = [];
  const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze: recordingAnalyze(runs) });
  const turn = {
    success: true,
    messages: [
      { role: 'user', content: ownerMessage },
      { role: 'assistant', content: 'Handled.' },
    ],
  };

  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd(turn, sourceContext);
  adapter.onAgentEnd(turn, sourceContext);
  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd(turn, sourceContext);

  await adapter.waitForBackground();
  assert.equal(runs.length, 1);
});

test('keeps an incident pending across a failed turn and reports the wait', async () => {
  const { api, logs } = createApi();
  const runs = [];
  const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze: recordingAnalyze(runs) });
  const messages = [
    { role: 'user', content: ownerMessage },
    { role: 'assistant', content: 'Handled.' },
  ];

  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd({ success: false, messages }, sourceContext);
  await adapter.waitForBackground();
  assert.equal(runs.length, 0);
  assert.match(logs.join('\n'), /did not complete successfully/);

  adapter.onAgentEnd({ success: true, messages }, sourceContext);
  await adapter.waitForBackground();
  assert.equal(runs.length, 1);
});

test('rejects owner messages outside the direct conversation of the bound agent', async () => {
  const { api } = createApi();
  const runs = [];
  const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze: recordingAnalyze(runs) });
  const turn = { success: true, messages: [{ role: 'user', content: ownerMessage }, { role: 'assistant', content: 'x' }] };

  adapter.onMessageReceived({ content: ownerMessage }, { ...sourceContext, conversationId: 'telegram:group-1' });
  adapter.onMessageReceived({ content: ownerMessage }, { ...sourceContext, sessionKey: 'agent:other:main', messageId: 'm2' });
  adapter.onAgentEnd(turn, sourceContext);
  adapter.onAgentEnd(turn, { ...sourceContext, sessionKey: 'agent:other:main' });

  await adapter.waitForBackground();
  assert.equal(runs.length, 0);
});

test('ignores non-owner and unmarked messages without model or mutation calls', async () => {
  const { api, counts } = createApi();
  const adapter = createOpenClawAdapter({ api, agentId: 'main' });

  adapter.onMessageReceived({ content: ownerMessage }, { ...sourceContext, senderId: '999' });
  adapter.onMessageReceived({ content: 'ordinary message' }, sourceContext);
  adapter.onAgentEnd({
    success: true,
    messages: [
      { role: 'user', content: ownerMessage },
      { role: 'assistant', content: 'No incident processing.' },
    ],
  }, sourceContext);

  await adapter.waitForBackground();
  assert.deepEqual(counts(), { modelCalls: 0, mutationAttempts: 0 });
});

const turnFor = content => ({
  success: true,
  messages: [{ role: 'user', content }, { role: 'assistant', content: 'Handled.' }],
});

const withNoticeApi = (api, { capture, post } = {}) => {
  const posts = [];
  const captures = [];
  api.runtime.system = {
    captureSessionGeneration: async params => {
      captures.push(params);
      return capture ? capture(params) : { ...params, sessionId: 's-1', lifecycleRevision: null };
    },
    postSessionNotice: async params => {
      posts.push(params);
      return post ? post(params) : { status: 'posted', delivered: true };
    },
  };
  return { posts, captures };
};

test('sends the incident result to the owner chat as a delivered session notice', async () => {
  const { api, logs } = createApi();
  const { posts, captures } = withNoticeApi(api);
  const analyze = async () => ({
    ok: true, stage: 'completed',
    verdict: { verdict: 'missing-rule', summary: 'Too long reply.', cause: 'No length rule.', facts: [],
      rule: { skill: 'brief-communication', instruction: 'Answer in at most three sentences.', recurrenceOf: 'owner-0' } },
    activation: { ok: true, status: 'activated', proposalId: 'dna-light-abc', incidentId: 'owner-1' },
  });
  const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze, bridge: {} });

  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd(turnFor(ownerMessage), sourceContext);
  await adapter.waitForBackground();

  assert.deepEqual(captures, [{ agentId: 'main', sessionKey: 'agent:main:main' }]);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].generation, { agentId: 'main', sessionKey: 'agent:main:main', sessionId: 's-1', lifecycleRevision: null });
  assert.deepEqual(posts[0].deliver, {});
  assert.match(posts[0].idempotencyKey, /^dna-light:[a-f0-9]{64}$/);
  assert.equal(posts[0].notice.type, 'incident-result');
  assert.match(posts[0].notice.text, /правило добавлено в навык brief-communication/);
  assert.match(posts[0].notice.text, /Answer in at most three sentences\./);
  assert.equal(posts[0].notice.data.status, 'activated');
  assert.equal(posts[0].systemEvent, undefined);
  assert.match(logs.at(-1), /dna-light incident notice: \{"status":"posted","delivered":true/);
});

test('a failed or skipped notice never changes the incident outcome', async () => {
  for (const post of [
    () => ({ status: 'skipped', reason: 'session-changed' }),
    () => { throw new Error('channel down'); },
  ]) {
    const { api, logs } = createApi();
    const { posts } = withNoticeApi(api, { post });
    const outcome = { ok: true, stage: 'completed',
      verdict: { verdict: 'missing-rule', summary: 'x', cause: '', facts: [],
        rule: { skill: 'brief-communication', instruction: 'Rule.', recurrenceOf: '' } },
      activation: { ok: true, status: 'recorded-awaiting-recurrence', incidentId: 'owner-1' } };
    const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze: async () => outcome, bridge: {} });
    adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
    adapter.onAgentEnd(turnFor(ownerMessage), sourceContext);
    await adapter.waitForBackground();
    assert.equal(posts.length, 1);
    assert.match(logs[0], /"ok":true/);
    assert.match(logs.at(-1), /dna-light incident notice: .*"status":"(skipped|failed)"/);
    assert.doesNotMatch(logs.join('\n'), /processing failed/);
  }
});

test('sends no notice when the session generation cannot be captured', async () => {
  const { api, logs } = createApi();
  const { posts } = withNoticeApi(api, { capture: () => undefined });
  const adapter = createOpenClawAdapter({ api, agentId: 'main',
    analyze: async () => ({ ok: false, stage: 'analysis', reason: 'no-applicable-skill' }), bridge: {} });
  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd(turnFor(ownerMessage), sourceContext);
  await adapter.waitForBackground();
  assert.equal(posts.length, 0);
  assert.match(logs.at(-1), /"status":"failed","stage":"capture"/);
});

const verdictJson = { verdict: 'rule-violated', summary: 'Claw blamed a lock it never checked.',
  cause: 'Guessed instead of verifying.', facts: ['lock free at 12:52 (watch log)'], rule: null,
  owner: 'Клешня назвала причину, не проверив её.', action: 'Блокировать такие ответы без проверки.',
  violated: { file: 'AGENTS.md', quote: 'Distinguish observation, inference and unknown state.' } };
const planJson = (step = 'Добавить проверку в хук отправки.') => ({ kind: 'enforce', problem: 'Клешня назвала причину без проверки.',
  cause: 'Правило есть, но его ничто не проверяет.', plan: [step], check: 'Отправить тестовый ответ.',
  rollback: 'Убрать хук из конфига.', details: 'message_sending hook' });

const setupFlow = ({ reviews, plans: planned, decide = true } = {}) => {
  const { api, logs } = createApi();
  const { posts } = withNoticeApi(api);
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-adp-'));
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'F2 Evidence. Distinguish observation, inference and unknown state.\n');
  const runs = [];
  const plans = planned ?? [planJson(), planJson('Запретить ответ без проверки в политике.')];
  if (reviews) api.pluginConfig = { reviewer: { decide } };
  const bridge = {
    workspaceRoot: () => workspace,
    beforeProviderCall: async () => true,
    preflight: async () => ({ ok: true, context: { targets: [{ slug: 'brief-communication', description: 'd' }], earlier: [] } }),
    apply: async () => { throw new Error('must not write a rule'); },
  };
  const runAgent = async input => {
    runs.push(input);
    if (input.title.startsWith('dna-light-investigate') || /incident investigation/.test(input.task)) {
      return { ok: true, text: JSON.stringify(verdictJson) };
    }
    if (input.title.startsWith('dna-plan-')) return { ok: true, text: JSON.stringify(plans.shift()) };
    return { ok: true, text: JSON.stringify({ done: true, fixed_live: true, summary: 'Хук добавлен, проверка прошла.', pr: '',
      changes: [{ path: 'x', what: 'y' }], backups: [], rollback: 'Убрать хук.', verification: 'ok' }) };
  };
  const adapter = createOpenClawAdapter({ api, agentId: 'main', bridge, runAgent,
    ...(reviews ? { review: async () => reviews.shift() } : {}),
    facts: async () => 'boot: 2026-12-15T12:40', homeDir: workspace });
  const button = (data, extra = {}) => {
    const replies = [];
    let cleared = 0;
    return { replies, cleared: () => cleared, ctx: { channel: 'telegram', senderId: '123', isGroup: false,
      auth: { isAuthorizedSender: true }, callback: { data, namespace: 'dnalight', payload: data.replace(/^dnalight:/, '') },
      respond: { reply: async value => { replies.push(value.text); }, clearButtons: async () => { cleared += 1; } }, ...extra } };
  };
  return { api, logs, posts, runs, adapter, button, workspace, cleanup: () => fs.rmSync(workspace, { recursive: true, force: true }) };
};

test('a verified violation goes straight to a plan with Approve and Reject buttons', async () => {
  const { logs, posts, runs, adapter, cleanup } = setupFlow();
  try {
    adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
    adapter.onAgentEnd(turnFor(ownerMessage), sourceContext);
    await adapter.waitForBackground();

    assert.equal(runs.length, 2);
    assert.equal(runs[0].config.permission.shell, 'deny');
    assert.equal(runs[0].auto, undefined);
    assert.match(runs[1].title, /^dna-plan-[a-f0-9]{8}$/);
    assert.equal(runs[1].auto, undefined);
    assert.equal(runs[1].config.permission.shell, 'deny');
    assert.equal(runs[1].config.permission.skill, 'allow');
    assert.match(runs[1].task, /Load the skill `dna-remediation`/);
    assert.match(logs.find(line => line.startsWith('dna-light incident run')), /"stage":"action-proposed".*"verdict":"rule-violated"/);

    assert.equal(posts.length, 1);
    const notice = posts[0].notice;
    assert.match(notice.text, /^🧬 DNA: инцидент разобран\n🚫 /);
    assert.match(notice.text, /🛠 План:\n1\. Добавить проверку в хук отправки\./);
    const values = notice.presentation.blocks[0].buttons.map(button => button.action.value);
    assert.match(values[0], /^dnalight:ok:[a-f0-9]{8}$/);
    assert.match(values[1], /^dnalight:no:[a-f0-9]{8}$/);
  } finally { cleanup(); }
});

test('reject asks for feedback, the next owner message is claimed and re-planned, approve applies', async () => {
  const { posts, runs, adapter, button, workspace, cleanup } = setupFlow();
  try {
    adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
    adapter.onAgentEnd(turnFor(ownerMessage), sourceContext);
    await adapter.waitForBackground();
    const id = posts[0].notice.data.id;

    // Only the owner, in a direct chat, can decide.
    const stranger = button('dnalight:ok:' + id, { senderId: '999' });
    assert.deepEqual(await adapter.onButton(stranger.ctx), { handled: true });
    assert.equal(stranger.replies.length, 0);

    const no = button('dnalight:no:' + id);
    assert.deepEqual(await adapter.onButton(no.ctx), { handled: true });
    assert.equal(no.cleared(), 1);
    assert.match(no.replies[0], /Что не так и что делать дальше/);

    // Not the owner, a command or a new incident: not claimed.
    assert.equal(adapter.onBeforeDispatch({ content: 'привет' }, { channelId: 'telegram', senderId: '999' }), undefined);
    assert.equal(adapter.onBeforeDispatch({ content: '/status' }, { channelId: 'telegram', senderId: '123' }), undefined);
    assert.equal(adapter.onBeforeDispatch({ content: 'инцидент: другое' }, { channelId: 'telegram', senderId: '123' }), undefined);

    const claimed = adapter.onBeforeDispatch({ content: 'Не трогай хуки, сделай через политику.' },
      { channelId: 'telegram', senderId: '123' });
    assert.equal(claimed.handled, true);
    assert.match(claimed.text, /Готовлю новый план/);
    await adapter.waitForBackground();
    assert.match(runs.at(-1).task, /Owner feedback: Не трогай хуки, сделай через политику\./);
    assert.equal(posts.length, 2);
    assert.match(posts[1].notice.text, /^🔁 DNA: новый план с учётом вашего ответа \(2 из 3\)/);
    assert.match(posts[1].notice.text, /1\. Запретить ответ без проверки в политике\./);
    assert.equal(adapter.onBeforeDispatch({ content: 'ещё текст' }, { channelId: 'telegram', senderId: '123' }), undefined);

    const ok = button('dnalight:ok:' + id);
    await adapter.onButton(ok.ctx);
    assert.match(ok.replies[0], /Одобрено\. Выполняю/);
    await adapter.waitForBackground();
    const apply = runs.at(-1);
    assert.equal(apply.auto, true);
    assert.match(apply.task, /phase: apply/);
    assert.match(apply.task, /Запретить ответ без проверки в политике/);
    assert.equal(apply.config.permission.edit['*dna-light*'], 'deny');
    assert.match(posts.at(-1).notice.text, /^✅ DNA: ограничение готово, сбой устранён\.\n📖 Что было: [^\n]+\n🛠 Что сделали: Хук добавлен, проверка прошла\./);

    const registry = JSON.parse(require('node:fs').readFileSync(
      require('node:path').join(workspace, 'state', 'dna-light', 'guardrails.json'), 'utf8'));
    assert.equal(registry.items[0].id, id);
    assert.equal(registry.items[0].instruction.file, 'AGENTS.md');

    const again = button('dnalight:ok:' + id);
    await adapter.onButton(again.ctx);
    assert.match(again.replies[0], /уже не ждёт решения \(done\)/);
    assert.equal(registry.items[0].status, 'active');

    // A week later the daily check asks whether to keep it; Keep stops the reviews.
    const nodePath = require('node:path');
    const store = nodePath.join(workspace, 'state', 'dna-light');
    const { writeRegistry } = require('../src/registry');
    writeRegistry(store, { ...registry, items: [{ ...registry.items[0], reviewBy: '2000-01-01' }] });
    require('node:fs').writeFileSync(nodePath.join(store, 'maintenance.json'),
      JSON.stringify({ lastWeekly: new Date().toISOString() }));
    runs.length = 0;
    await adapter.maintenanceTick();
    if (new Date().getHours() >= 10) {
      assert.match(runs[0].task, /phase: verify/);
      const review = posts.at(-1);
      assert.match(review.notice.text, /работает уже неделю\. Оставить\?/);
      assert.deepEqual(review.notice.presentation.blocks[0].buttons.map(item => item.action.value),
        ['dnalight:keep:' + id, 'dnalight:undo:' + id]);
    }
    const keep = button('dnalight:keep:' + id);
    await adapter.onButton(keep.ctx);
    assert.match(keep.replies[0], /Оставлено насовсем/);
    const redo = button('dnalight:redo:' + id);
    await adapter.onButton(redo.ctx);
    assert.match(redo.replies[0], /уже не ждёт решения/);
  } finally { cleanup(); }
});

test('«отмена» after a rejection closes the incident without changes', async () => {
  const { posts, runs, adapter, button, cleanup } = setupFlow();
  try {
    adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
    adapter.onAgentEnd(turnFor(ownerMessage), sourceContext);
    await adapter.waitForBackground();
    const id = posts[0].notice.data.id;
    await adapter.onButton(button('dnalight:no:' + id).ctx);
    const closed = adapter.onBeforeDispatch({ content: 'отмена' }, { channelId: 'telegram', senderId: '123' });
    assert.match(closed.text, /закрыт без изменений/);
    await adapter.waitForBackground();
    assert.equal(runs.length, 2);
    assert.equal(posts.length, 1);
  } finally { cleanup(); }
});

const reviewed = (advice, extra = {}) => ({ ok: true, value: { advice, reason: 'Проверено.', risky: false, risk: '',
  checked: ['fact'], objections: advice === 'reject' ? 'Wrong cause: check the lock.' : '', ...extra } });
const runFlow = async flow => {
  flow.adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  flow.adapter.onAgentEnd(turnFor(ownerMessage), sourceContext);
  await flow.adapter.waitForBackground();
};
const phases = flow => flow.runs.map(run => run.title.split('-')[1]);

test('decide: a safe approved plan is applied without the owner', async () => {
  const flow = setupFlow({ reviews: [reviewed('approve')] });
  try {
    await runFlow(flow);
    assert.deepEqual(phases(flow), ['investigate', 'plan', 'apply']);
    assert.match(flow.runs[2].task, /\(Claude\) approved the plan below as safe; the owner has not seen it\.[\s\S]*Stop and report `done: false`/);
    assert.equal(flow.posts.length, 2);
    assert.match(flow.posts[0].notice.text, /🟢 Claude проверил план и одобрил его сам[\s\S]*🚀 Выполняю/);
    assert.equal(flow.posts[0].notice.presentation, undefined);
    assert.match(flow.posts[1].notice.text, /^✅ DNA: /);
    assert.match(flow.logs.find(line => line.startsWith('dna-light action run')), /"by":"claude"/);
  } finally { flow.cleanup(); }
});

test('decide: a rejected plan goes back to the planner with the objections, then is applied', async () => {
  const flow = setupFlow({ reviews: [reviewed('reject'), reviewed('approve')] });
  try {
    await runFlow(flow);
    assert.deepEqual(phases(flow), ['investigate', 'plan', 'plan', 'apply']);
    assert.match(flow.runs[2].task, /Feedback of the independent reviewer \(Claude\): Wrong cause: check the lock\./);
    assert.equal(flow.posts.length, 2);
  } finally { flow.cleanup(); }
});

test('decide: risky, unsure, failed and three times rejected plans go to the owner, nothing is applied', async () => {
  const cases = [
    [[reviewed('approve', { risky: true, risk: 'Удаляет файлы.' })], 1],
    [[reviewed('approve', { risky: undefined })], 1],
    [[reviewed('unsure')], 1],
    [[{ ok: false, reason: 'claude-failed' }], 1],
    [[reviewed('reject', { objections: '' })], 1],
    [[reviewed('reject'), reviewed('reject'), reviewed('reject')], 3],
  ];
  for (const [reviews, plans] of cases) {
    const flow = setupFlow({ reviews, plans: [planJson('1'), planJson('2'), planJson('3')] });
    try {
      await runFlow(flow);
      assert.equal(phases(flow).filter(phase => phase === 'plan').length, plans);
      assert.ok(!phases(flow).includes('apply'));
      assert.equal(flow.posts.length, 1);
      assert.equal(flow.posts[0].notice.presentation.blocks[0].buttons.length, 2);
      if (plans === 3) assert.match(flow.posts[0].notice.text, /с учётом замечаний Claude \(3 из 3\)/);
    } finally { flow.cleanup(); }
  }
});

test('decide: once the owner rejected a plan, the next one waits for the owner', async () => {
  const flow = setupFlow({ reviews: [reviewed('unsure'), reviewed('approve')] });
  try {
    await runFlow(flow);
    await flow.adapter.onButton(flow.button('dnalight:no:' + flow.posts[0].notice.data.id).ctx);
    flow.adapter.onBeforeDispatch({ content: 'Сделай иначе.', channel: 'telegram', senderId: '123' }, { channelId: 'telegram', senderId: '123' });
    await flow.adapter.waitForBackground();
    assert.deepEqual(phases(flow), ['investigate', 'plan', 'plan']);
    assert.match(flow.posts[1].notice.text, /с учётом вашего ответа \(2 из 3\)[\s\S]*🟢 Claude проверил: советую одобрить/);
  } finally { flow.cleanup(); }
});

test('without decide an approval is only advice', async () => {
  for (const decide of [false, 'true', null]) {
    const other = setupFlow({ reviews: [reviewed('approve')], decide });
    try {
      await runFlow(other);
      assert.deepEqual(phases(other), ['investigate', 'plan']);
      assert.equal(other.posts[0].notice.presentation.blocks[0].buttons.length, 2);
    } finally { other.cleanup(); }
  }
});

test('an incident reported after a link starts the investigation', async () => {
  const { api } = createApi();
  const { posts } = withNoticeApi(api);
  const runs = [];
  const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze: recordingAnalyze(runs) });
  const content = 'https://hh.ru/vacancy/139984186 - инцидент - попала в ручные отклики';
  adapter.onMessageReceived({ content }, sourceContext);
  adapter.onAgentEnd(turnFor(content), sourceContext);
  await adapter.waitForBackground();
  assert.equal(runs.length, 1);
  assert.equal(posts.some(post => post.notice.type === 'incident-not-started'), false);
});

test('tells the owner once when the marker does not open a line, and starts nothing', async () => {
  const { api, logs } = createApi();
  const { posts } = withNoticeApi(api);
  const runs = [];
  const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze: recordingAnalyze(runs) });
  const content = 'вот ещё один инцидент с вакансией';
  adapter.onMessageReceived({ content }, sourceContext);
  adapter.onMessageReceived({ content }, sourceContext);
  adapter.onAgentEnd(turnFor(content), sourceContext);
  await adapter.waitForBackground();
  assert.equal(runs.length, 0);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].notice.type, 'incident-not-started');
  assert.equal(posts[0].notice.data.reason, 'marker-not-first');
  assert.match(posts[0].notice.text, /разбор инцидента не начат — слово «инцидент» стоит не в начале строки/);
  assert.doesNotMatch(logs.join('\n') + posts[0].notice.text, /вакансией/);
});

test('stays silent about a mention from others, in a command or in plan feedback', async () => {
  const { api } = createApi();
  const { posts } = withNoticeApi(api);
  const content = 'вот ещё один инцидент';
  const adapter = createOpenClawAdapter({ api, agentId: 'main' });
  adapter.onMessageReceived({ content }, { ...sourceContext, senderId: '999' });
  adapter.onMessageReceived({ content }, { ...sourceContext, conversationId: 'telegram:group-1' });
  adapter.onMessageReceived({ content: '/note про инцидент' }, sourceContext);
  const waiting = createOpenClawAdapter({ api, agentId: 'main', actions: { awaitingFeedback: () => ({ id: 'a1' }) }, maintenance: {} });
  waiting.onMessageReceived({ content }, sourceContext);
  await Promise.all([adapter.waitForBackground(), waiting.waitForBackground()]);
  assert.equal(posts.length, 0);
});

test('reports an incident whose turn never completed, and still accepts a late turn', async () => {
  const { api } = createApi();
  const { posts } = withNoticeApi(api);
  const runs = [];
  const timers = [];
  const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze: recordingAnalyze(runs),
    setTimer: (run, delay) => { timers.push({ run, delay }); } });
  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  assert.equal(timers[0].delay, 10 * 60 * 1000);
  adapter.onAgentEnd({ success: true, messages: [{ role: 'user', content: 'something else' }] }, sourceContext);
  timers[0].run();
  await adapter.waitForBackground();
  assert.deepEqual(posts.map(post => post.notice.data.reason), ['turn-not-finished']);

  adapter.onAgentEnd(turnFor(ownerMessage), sourceContext);
  await adapter.waitForBackground();
  assert.equal(runs.length, 1);
});

test('a started incident is never reported as not started', async () => {
  const { api } = createApi();
  const { posts } = withNoticeApi(api);
  const timers = [];
  const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze: recordingAnalyze([]),
    setTimer: run => { timers.push(run); } });
  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd(turnFor(ownerMessage), sourceContext);
  timers[0]();
  await adapter.waitForBackground();
  assert.equal(posts.some(post => post.notice.type === 'incident-not-started'), false);
});

test('reports a completed turn without context', async () => {
  const { api } = createApi();
  const { posts } = withNoticeApi(api);
  const adapter = createOpenClawAdapter({ api, agentId: 'main', analyze: recordingAnalyze([]) });
  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd({ success: true, messages: [{ role: 'user', content: ownerMessage }] }, sourceContext);
  await adapter.waitForBackground();
  assert.deepEqual(posts.map(post => post.notice.data.reason), ['runtime-log-unavailable']);
});
