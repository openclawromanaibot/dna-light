'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenClawAdapter, supportsInternalEvents } = require('../src/openclaw-adapter');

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

const createApi = (version = '2026.12.11') => {
  const handlers = {};
  const logs = [];
  let modelCalls = 0;
  let queued = 0;
  const api = {
    runtime: {
      version,
      config: { current: () => ({ commands: { ownerAllowFrom: ['telegram:123'] } }) },
      llm: {
        complete: async request => {
          modelCalls += 1;
          assert.doesNotMatch(request.messages[0].content, /PRIOR HISTORY/);
          return { instruction };
        },
      },
      system: {
        captureSessionEventTarget: async () => ({ captured: true }),
        enqueueSessionEvent: (message, options) => {
          queued += 1;
          assert.match(message, /L2_INSTRUCTION:/);
          assert.equal(options.presentation, 'internal');
          assert.equal(options.sessionKey, sourceContext.sessionKey);
          queueMicrotask(() => handlers.skill_changed({
            source: 'workshop',
            action: 'updated',
            after: { files: [{ path: 'SKILL.md', content: instruction }] },
          }, { agentId: 'main' }));
          return {
            accepted: Promise.resolve({ ok: true }),
            settled: Promise.resolve({ status: 'completed' }),
          };
        },
      },
    },
    lifecycle: { runInBackgroundContext: task => task(), onDispose: () => () => {} },
    logger: { info: value => logs.push(value), warn: value => logs.push(value) },
    on: (name, handler) => { handlers[name] = handler; },
  };
  return { api, handlers, logs, counts: () => ({ modelCalls, queued }) };
};

test('accepts only supported OpenClaw internal-event versions', () => {
  assert.equal(supportsInternalEvents('2026.12.10'), false);
  assert.equal(supportsInternalEvents('v2026.12.11'), true);
  assert.equal(supportsInternalEvents('2027.1.1'), true);
  assert.equal(supportsInternalEvents('unknown'), false);
});

test('runs one marked owner incident and confirms the committed Skill Workshop change', async () => {
  const { api, handlers, logs, counts } = createApi();
  const adapter = createOpenClawAdapter({ api, agentId: 'main' });
  api.on('skill_changed', adapter.onSkillChanged);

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
  assert.deepEqual(counts(), { modelCalls: 1, queued: 1 });
  assert.equal(handlers.skill_changed, adapter.onSkillChanged);
  assert.match(logs[0], /"ok":true/);
  assert.match(logs[0], /"stage":"completed"/);
});

test('ignores non-owner and unmarked messages without model or executor calls', async () => {
  const { api, handlers, counts } = createApi();
  const adapter = createOpenClawAdapter({ api, agentId: 'main' });
  api.on('skill_changed', adapter.onSkillChanged);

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
  assert.deepEqual(counts(), { modelCalls: 0, queued: 0 });
  assert.equal(handlers.skill_changed, adapter.onSkillChanged);
});

test('fails closed on hosts without internal event guarantees', async () => {
  const { api, logs, counts } = createApi('2026.12.10');
  const adapter = createOpenClawAdapter({ api, agentId: 'main' });
  api.on('skill_changed', adapter.onSkillChanged);

  adapter.onMessageReceived({ content: ownerMessage }, sourceContext);
  adapter.onAgentEnd({
    success: true,
    messages: [
      { role: 'user', content: ownerMessage },
      { role: 'assistant', content: 'I investigated the timeout.' },
    ],
  }, sourceContext);

  await adapter.waitForBackground();
  assert.deepEqual(counts(), { modelCalls: 1, queued: 0 });
  assert.match(logs[0], /"ok":false/);
  assert.match(logs[0], /"stage":"activation"/);
});
