import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createOpenClawAdapter } = require('../src/openclaw-adapter.js');

export default {
  id: 'dna-light',
  name: 'DNA Light',
  description: 'Minimal incident-to-L2 improvement loop for OpenClaw',
  register(api) {
    const agentId = api.pluginConfig?.agentId;
    if (typeof agentId !== 'string' || !agentId) {
      api.logger?.warn?.('dna-light disabled: configured agentId is required');
      return;
    }

    const adapter = createOpenClawAdapter({ api, agentId });
    api.on('message_received', adapter.onMessageReceived);
    api.on('agent_end', adapter.onAgentEnd);
    api.on('skill_changed', adapter.onSkillChanged);
    api.lifecycle?.onDispose?.(() => adapter.waitForBackground());
  },
};
