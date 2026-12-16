import { createRequire } from 'node:module';
import path from 'node:path';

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
    // The discovered plugin root (the dist build), not the host's captured copy behind import.meta.url.
    const pluginDir = typeof api.rootDir === 'string' && api.rootDir ? api.rootDir
      : typeof api.source === 'string' && api.source ? path.dirname(path.dirname(api.source)) : undefined;
    const adapter = createOpenClawAdapter({ api, agentId, opencode, pluginDir });
    api.on('message_received', adapter.onMessageReceived);
    api.on('agent_end', adapter.onAgentEnd);
    api.on('before_dispatch', adapter.onBeforeDispatch);
    api.registerInteractiveHandler({ channel: 'telegram', namespace: 'dnalight', handler: adapter.onButton });

    // Daily live check of applied remedies and weekly cleanup, on the host-owned scheduler.
    if (api.registrationMode !== undefined && api.registrationMode !== 'full') return;
    if (typeof api.registerService !== 'function') return;
    api.registerService({
      id: 'dna-light-maintenance',
      apiVersion: 2,
      start({ scheduler }) {
        if (!scheduler) {
          api.logger?.warn?.('dna-light maintenance disabled: host scheduler unavailable');
          return;
        }
        scheduler.schedule({ id: 'tick', delayMs: 5 * 60_000, everyMs: 60 * 60_000, run: () => adapter.maintenanceTick() });
      },
    });
  },
};
