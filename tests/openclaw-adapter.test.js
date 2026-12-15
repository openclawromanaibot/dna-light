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

test('analyzes one marked owner incident but refuses unsafe direct Workshop mutation', async () => {
  const { api, logs, counts } = createApi();
  const adapter = createOpenClawAdapter({ api, agentId: 'main' });

  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd({
    success: true,
    messages: [
      { role: 'user', content: 'PRIOR HISTORY must not enter the prompt' },
      { role: 'user', content: ownerMessage },
      { role: 'assistant', content: 'I investigated the timeout.' },
    ],
  }, sourceContext);

  await adapter.waitForBackground();
  assert.deepEqual(counts(), { modelCalls: 1, mutationAttempts: 0 });
  assert.match(logs[0], /"ok":false/);
  assert.match(logs[0], /"stage":"activation"/);
  assert.match(logs[0], /"reason":"host-executor-refused"/);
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
