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
  assert.equal(logs.length, 1);
  assert.match(logs[0], /"ok":false/);
  assert.match(logs[0], /"stage":"activation-preflight"/);
  assert.match(logs[0], /"reason":"owner-gated-l2-mutation-bridge-unavailable"/);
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
