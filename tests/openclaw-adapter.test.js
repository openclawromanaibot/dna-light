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
    instruction: { skill: 'brief-communication', instruction: 'Answer in at most three sentences.' },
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
      instruction: { skill: 'brief-communication', instruction: 'Rule.' },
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
