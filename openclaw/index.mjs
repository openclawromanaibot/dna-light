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

    const opencode = api.pluginConfig?.opencode ?? {};
    const adapter = createOpenClawAdapter({ api, agentId, opencode });
    api.on('message_received', adapter.onMessageReceived);
    api.on('agent_end', adapter.onAgentEnd);
    api.registerCommand({
      name: 'dnaenforce',
      description: 'DNA Light: confirm an infrastructure enforcement plan (/dnaenforce <id>)',
      acceptsArgs: true,
      requireAuth: true,
      handler: ctx => adapter.onEnforceCommand(ctx),
    });
  },
};
