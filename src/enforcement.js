'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { extractJson } = require('./opencode');

const STORE_VERSION = 1;
const MAX_PLANS = 50;
const PLAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ID = /^[a-f0-9]{8}$/;

const clip = (value, limit) => (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim().slice(0, limit);

/**
 * OpenCode policy for the enforcer: everything allowed (it runs with --auto)
 * except editing the DNA plugins themselves and the agent's own instructions:
 * enforcement must not depend on the agent reading or obeying text.
 */
const enforcerConfig = workspace => ({
  permission: {
    external_directory: 'allow',
    edit: {
      '*': 'allow',
      '*dna-light*': 'deny',
      '*dna-evolution-review*': 'deny',
      [path.join(workspace, 'AGENTS.md')]: 'deny',
      [path.join(workspace, 'skills') + '*']: 'deny',
      [path.join(workspace, 'instructions') + '*']: 'deny',
    },
  },
});

function buildEnforcementTask({ plan, workspace, agentId, backupDir, docsDir }) {
  return [
    '# Infrastructure enforcement',
    '',
    'You are the infrastructure enforcement engineer on this Windows host. The owner approved this task.',
    'The OpenClaw agent `' + agentId + '` ("Claw", workspace `' + workspace + '`) violated an existing instruction.',
    'An investigation established it. Implement a host-level guardrail so that this violation is blocked or',
    'automatically caught in the future WITHOUT relying on the agent reading or obeying instructions.',
    '',
    '## The violated instruction',
    'File: `' + path.join(workspace, plan.file) + '`',
    '> ' + plan.quote,
    '',
    '## Investigation',
    'What happened: ' + plan.summary,
    'Cause: ' + plan.cause,
    ...plan.facts.map(fact => '- ' + fact),
    '',
    '## How',
    '1. Read the instruction in context and work out which concrete agent action or message the guardrail must stop or check.',
    '2. Choose the smallest effective mechanism the host already supports, for example: OpenClaw configuration',
    '   (tool policy, exec approvals), an OpenClaw plugin hook such as `before_tool_call` or `message_sending`,',
    '   Windows file or folder permissions, a git hook. Use only documented OpenClaw features; the docs are in `' + docsDir + '`.',
    '   A guardrail that only adds more instructions or memory text is not acceptable.',
    '3. Before changing any existing file, copy it into `' + backupDir + '` (keep the relative layout).',
    '4. Apply the change. Prefer config hot reload or `openclaw plugins reload` over restarting the gateway.',
    '5. Verify it: show that the violating action is now blocked or caught and that normal work still passes.',
    '',
    '## Limits',
    '- Do not edit the agent\'s instructions (AGENTS.md, skills, instructions): enforcement lives outside them.',
    '- Do not modify the DNA plugins (`dna-light`, `dna-evolution-review`) or weaken any existing security control.',
    '- Do not commit or push to any git repository; do not read or print credentials.',
    '- If no safe guardrail is possible, change nothing and explain why.',
    '',
    '## Output',
    'Finish with one JSON object and nothing after it:',
    '{"done": true|false, "summary": "what you did, max 600 chars", "changes": [{"path": "...", "what": "..."}],',
    ' "backups": ["..."], "rollback": "exact steps to undo, max 600 chars", "verification": "what you checked and the result, max 600 chars"}',
  ].join('\n');
}

const parseReport = text => {
  const value = extractJson(text);
  if (!value || typeof value.done !== 'boolean') return { ok: false, reason: 'invalid-enforcement-report' };
  return {
    ok: true,
    value: {
      done: value.done,
      summary: clip(value.summary, 600),
      changes: (Array.isArray(value.changes) ? value.changes : []).slice(0, 12)
        .map(change => ({ path: clip(change?.path, 260), what: clip(change?.what, 200) })),
      backups: (Array.isArray(value.backups) ? value.backups : []).slice(0, 12).map(item => clip(item, 260)),
      rollback: clip(value.rollback, 600),
      verification: clip(value.verification, 600),
    },
  };
};

/**
 * Enforcement plans: proposed after a verified violation, executed by OpenCode
 * only after the owner confirms with `/dnaenforce <id>`.
 * @param {{storeDir:()=>string|null, runOpenCode:Function, agentId:string, now?:()=>number,
 *   homeDir?:string, docsDir?:string, opencode?:{command?:string,model?:string,timeoutMs?:number}}} options
 */
function createEnforcement(options) {
  const now = options.now ?? Date.now;
  const homeDir = options.homeDir ?? os.homedir();
  let running = null;

  const storeFile = () => {
    const dir = options.storeDir();
    return dir ? path.join(dir, 'enforcement.json') : null;
  };
  const read = file => {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value?.version === STORE_VERSION && Array.isArray(value.plans)) return value;
    } catch { /* missing or corrupt: start empty */ }
    return { version: STORE_VERSION, plans: [] };
  };
  const write = (file, store) => {
    const cutoff = now() - PLAN_TTL_MS;
    store.plans = store.plans.filter(plan => Date.parse(plan.at) >= cutoff || plan.status === 'running')
      .slice(-MAX_PLANS);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  };
  const update = (file, id, patch) => {
    const store = read(file);
    const plan = store.plans.find(item => item.id === id);
    if (plan) Object.assign(plan, patch);
    write(file, store);
    return plan;
  };

  /** Record a plan for a verified violation; returns its id (stable per incident). */
  const propose = ({ verdict, ref }) => {
    const file = storeFile();
    if (!file) return { ok: false, reason: 'enforcement-store-unavailable' };
    const id = crypto.createHash('sha256').update(ref + '\n' + verdict.violated.file + '\n' + verdict.violated.quote)
      .digest('hex').slice(0, 8);
    const store = read(file);
    if (!store.plans.some(plan => plan.id === id)) {
      store.plans.push({
        id, at: new Date(now()).toISOString(), status: 'awaiting-owner',
        file: verdict.violated.file, quote: verdict.violated.quote,
        summary: verdict.summary, cause: verdict.cause, facts: verdict.facts, report: null,
      });
      write(file, store);
    }
    return { ok: true, id };
  };

  /** Run an approved plan. Resolves with the final plan state. */
  const execute = async id => {
    const file = storeFile();
    if (!file) return { ok: false, reason: 'enforcement-store-unavailable' };
    if (!ID.test(id)) return { ok: false, reason: 'unknown-plan' };
    const plan = read(file).plans.find(item => item.id === id);
    if (!plan) return { ok: false, reason: 'unknown-plan' };
    if (plan.status !== 'awaiting-owner') return { ok: false, reason: 'plan-' + plan.status };
    if (running) return { ok: false, reason: 'enforcement-busy' };

    running = id;
    try {
      update(file, id, { status: 'running', startedAt: new Date(now()).toISOString() });
      const workspace = path.resolve(path.dirname(file), '..', '..');
      const backupDir = path.join(homeDir, '.openclaw', 'backups', 'dna-enforcement', id);
      const result = await options.runOpenCode({
        task: buildEnforcementTask({
          plan, workspace, agentId: options.agentId, backupDir,
          docsDir: options.docsDir ?? path.join(homeDir, 'AppData', 'Roaming', 'npm', 'node_modules', 'openclaw', 'docs'),
        }),
        config: enforcerConfig(workspace),
        cwd: homeDir,
        workDir: path.join(path.dirname(file), 'opencode', 'enforce-' + id),
        title: 'dna-enforce-' + id,
        timeoutMs: options.opencode?.timeoutMs ?? 30 * 60 * 1000,
        auto: true,
        model: options.opencode?.model,
        command: options.opencode?.command,
      });
      const report = result.ok ? parseReport(result.text) : result;
      const status = report.ok ? (report.value.done ? 'done' : 'not-done') : 'failed';
      const final = update(file, id, {
        status, endedAt: new Date(now()).toISOString(),
        report: report.ok ? report.value : null, reason: report.ok ? null : report.reason,
      });
      return { ok: true, plan: final, backupDir };
    } finally {
      running = null;
    }
  };

  const get = id => {
    const file = storeFile();
    return file && ID.test(id) ? read(file).plans.find(item => item.id === id) ?? null : null;
  };

  return { propose, execute, get };
}

module.exports = { createEnforcement, buildEnforcementTask, parseReport, enforcerConfig };
