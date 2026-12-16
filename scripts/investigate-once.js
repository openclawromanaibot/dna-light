'use strict';

// Run the real investigator once, outside the gateway, against a live workspace (read-only).
// Usage: node scripts/investigate-once.js <workspace> <message-file> <turn-log-file> <work-dir>
const fs = require('node:fs');
const path = require('node:path');
const { runOpenCode } = require('../src/opencode');
const { buildInvestigationTask, parseVerdict, investigatorConfig } = require('../src/investigator');
const { collectFacts, gatewayLogPath } = require('../src/facts');

const [workspace, messageFile, turnFile, workDir] = process.argv.slice(2);
if (!workDir) {
  console.error('usage: investigate-once.js <workspace> <message-file> <turn-log-file> <work-dir>');
  process.exit(2);
}
const description = slug => {
  const text = fs.readFileSync(path.join(workspace, 'skills', slug, 'SKILL.md'), 'utf8');
  return (text.match(/^description:\s*"?(.*?)"?\s*$/m) || [])[1] || slug;
};

(async () => {
  const context = { targets: ['brief-communication', 'git-branch-workflow']
    .map(slug => ({ slug, description: description(slug) })), earlier: [] };
  const task = buildInvestigationTask({
    message: fs.readFileSync(messageFile, 'utf8'), turnLog: fs.readFileSync(turnFile, 'utf8'),
    facts: await collectFacts(), workspace, logPath: gatewayLogPath(), agentId: 'main', context,
  });
  const started = Date.now();
  const run = await runOpenCode({ task, config: investigatorConfig(), cwd: workspace, workDir,
    title: 'dna-investigate-manual', timeoutMs: 20 * 60 * 1000 });
  console.log(JSON.stringify({ seconds: Math.round((Date.now() - started) / 1000), run: run.ok ? 'ok' : run.reason }));
  if (!run.ok) process.exit(1);
  console.log(JSON.stringify(parseVerdict(run.text, { workspace, context }), null, 2));
})();
