'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { extractJson } = require('./opencode');
const { investigatorConfig } = require('./investigator');
const { readRegistry, writeRegistry, writeJson, reviewDate } = require('./registry');

const STORE_VERSION = 2;
const MAX_PLANS = 50;
const PLAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FEEDBACK_TTL_MS = 30 * 60 * 1000;
const MAX_REVISIONS = 3;
const ID = /^[a-f0-9]{8}$/;
const SKILL = 'dna-remediation';

const clip = (value, limit) => (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim().slice(0, limit);

/**
 * OpenCode policy for the apply phase: everything allowed (it runs with --auto)
 * except editing the DNA plugins themselves and the agent's own instructions.
 */
const applyConfig = workspace => ({
  permission: {
    external_directory: 'allow',
    skill: 'allow',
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

/** The plan phase only reads: the investigator's policy plus the skill tool. */
const planConfig = () => {
  const config = investigatorConfig();
  return { permission: { ...config.permission, skill: 'allow' } };
};

const incidentBlock = (plan, workspace, agentId) => [
  '## Incident',
  'Agent: `' + agentId + '` ("Claw"), workspace `' + workspace + '`.',
  'Remedy kind from the investigation: **' + plan.kind + '**' +
    (plan.kind === 'enforce' ? ' (an existing instruction was not followed).' : ' (a defect).'),
  plan.file ? 'Instruction not followed, in `' + path.join(workspace, plan.file) + '`:\n> ' + plan.quote : '',
  'What happened: ' + plan.summary,
  'Cause (the investigator could only read files; verify it): ' + plan.cause,
  ...plan.facts.map(fact => '- ' + fact),
  plan.action ? 'Investigator\'s suggestion: ' + plan.action : '',
].filter(Boolean);

function buildPlanTask({ plan, workspace, agentId, docsDir }) {
  const feedback = plan.revisions.filter(item => item.feedback);
  return [
    '# DNA remediation - phase: plan',
    '',
    'Load the skill `' + SKILL + '` and follow its plan phase. You can only read files.',
    'OpenClaw docs: `' + docsDir + '`.',
    '',
    ...incidentBlock(plan, workspace, agentId),
    ...(feedback.length ? ['', '## Earlier rejected plans, with the feedback',
      ...feedback.flatMap((item, index) => ['### Plan ' + (index + 1),
        JSON.stringify({ plan: item.plan.plan, check: item.plan.check }), (item.by === 'claude' ? 'Feedback of the independent reviewer (Claude): ' : 'Owner feedback: ') + item.feedback])] : []),
  ].join('\n');
}

function buildApplyTask({ plan, workspace, agentId, backupDir, docsDir, workDir, by = 'owner' }) {
  const approved = plan.current;
  return [
    '# DNA remediation - phase: apply',
    '',
    'Load the skill `' + SKILL + '` and follow its apply phase. ' + (by === 'claude'
      ? 'An independent reviewer (Claude) approved the plan below as safe; the owner has not seen it.' : 'The owner approved the plan below.'),
    ...(by === 'claude' ? ['Stop and report `done: false` if a step turns out to delete data, overwrite it without a backup, change',
      'credentials or access rights, send or submit anything to other people or sites, or be impossible to undo.'] : []),
    'Backup folder: `' + backupDir + '`. Work folder (clones go here): `' + workDir + '`.',
    'OpenClaw docs: `' + docsDir + '`.',
    '',
    ...incidentBlock(plan, workspace, agentId),
    '',
    '## Approved plan',
    JSON.stringify({ kind: approved.kind, plan: approved.plan, check: approved.check, rollback: approved.rollback }),
    'Details: ' + approved.details,
  ].join('\n');
}

const parsePlan = text => {
  const value = extractJson(text);
  if (!value || !['enforce', 'fix', 'none'].includes(value.kind)) return { ok: false, reason: 'invalid-plan' };
  const plan = {
    kind: value.kind,
    problem: clip(value.problem, 300),
    cause: clip(value.cause, 300),
    plan: (Array.isArray(value.plan) ? value.plan : []).map(step => clip(step, 300)).filter(Boolean).slice(0, 5),
    check: clip(value.check, 300),
    rollback: clip(value.rollback, 300),
    details: clip(value.details, 1500),
  };
  if (!plan.problem || (plan.kind !== 'none' && !plan.plan.length)) return { ok: false, reason: 'invalid-plan' };
  return { ok: true, value: plan };
};

const parseReport = text => {
  const value = extractJson(text);
  if (!value || typeof value.done !== 'boolean') return { ok: false, reason: 'invalid-apply-report' };
  const pr = clip(value.pr, 200);
  return {
    ok: true,
    value: {
      done: value.done,
      fixedLive: value.done === true && value.fixed_live === true,
      summary: clip(value.summary, 400),
      pr: /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr) ? pr : '',
      changes: (Array.isArray(value.changes) ? value.changes : []).slice(0, 12)
        .map(change => ({ path: clip(change?.path, 260), what: clip(change?.what, 200) })),
      backups: (Array.isArray(value.backups) ? value.backups : []).slice(0, 12).map(item => clip(item, 260)),
      rollback: clip(value.rollback, 300),
      rollbackSteps: clip(value.rollback_steps, 1000),
      verification: clip(value.verification, 600),
    },
  };
};

/**
 * Remedies for violated instructions (enforce) and defects (fix).
 * propose -> plan (OpenCode, read-only, skill dna-remediation) -> owner taps
 *   approve -> apply (OpenCode --auto) -> report, recorded in guardrails.json
 *   reject  -> owner feedback -> plan again (at most 3 plans), or closed
 * @param {{storeDir:()=>string|null, runOpenCode:Function, agentId:string, now?:()=>number,
 *   review?:Function|null, decide?:boolean, homeDir?:string, docsDir?:string, opencode?:{command?:string,model?:string,timeoutMs?:number,planTimeoutMs?:number}}} options
 */
function createActions(options) {
  const now = options.now ?? Date.now;
  const homeDir = options.homeDir ?? os.homedir();
  const docsDir = options.docsDir ?? defaultDocsDir(homeDir);
  // One run that may change the system at a time, shared with the daily maintenance.
  const lock = options.lock ?? createLock();

  const dir = () => options.storeDir();
  const storeFile = () => { const base = dir(); return base ? path.join(base, 'actions.json') : null; };
  const read = file => {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value?.version === STORE_VERSION && Array.isArray(value.plans)) return value;
    } catch { /* missing or corrupt: start empty */ }
    return { version: STORE_VERSION, plans: [] };
  };
  const write = (file, store) => {
    const cutoff = now() - PLAN_TTL_MS;
    store.plans = store.plans.filter(plan => Date.parse(plan.at) >= cutoff || ['planning', 'running'].includes(plan.status))
      .slice(-MAX_PLANS);
    writeJson(file, store);
  };
  const update = (file, id, patch) => {
    const store = read(file);
    const plan = store.plans.find(item => item.id === id);
    if (plan) Object.assign(plan, typeof patch === 'function' ? patch(plan) : patch);
    write(file, store);
    return plan ?? null;
  };
  const workspaceOf = file => path.resolve(path.dirname(file), '..', '..');
  const workDirOf = (file, plan, phase) =>
    path.join(path.dirname(file), 'opencode', phase + '-' + plan.id + '-' + plan.revisions.length);
  const run = (file, plan, phase, input) => options.runOpenCode({
    ...input,
    cwd: phase === 'plan' ? workspaceOf(file) : homeDir,
    workDir: workDirOf(file, plan, phase),
    title: 'dna-' + phase + '-' + plan.id,
    model: options.opencode?.model,
    command: options.opencode?.command,
  });

  /** Record a remedy for a verified violation or a defect; returns its id (stable per incident). */
  const propose = ({ verdict, ref, sessionKey }) => {
    const file = storeFile();
    if (!file) return { ok: false, reason: 'action-store-unavailable' };
    const kind = verdict.verdict === 'rule-violated' ? 'enforce' : 'fix';
    const violated = verdict.violated ?? { file: '', quote: '' };
    const id = crypto.createHash('sha256').update(ref + '\n' + kind + '\n' + violated.file + '\n' + violated.quote)
      .digest('hex').slice(0, 8);
    const store = read(file);
    if (!store.plans.some(plan => plan.id === id)) {
      store.plans.push({
        id, kind, at: new Date(now()).toISOString(), status: 'planning', sessionKey: sessionKey ?? null,
        file: violated.file, quote: violated.quote, action: verdict.action ?? '',
        summary: verdict.summary, cause: verdict.cause, facts: verdict.facts,
        current: null, revisions: [], feedbackUntil: null, report: null, reason: null,
      });
      write(file, store);
    }
    return { ok: true, id, kind };
  };

  /** Plan phase: research and an owner-facing plan. Resolves with the plan record. */
  const plan = async id => {
    const file = storeFile();
    if (!file || !ID.test(id)) return { ok: false, reason: 'unknown-plan' };
    const record = read(file).plans.find(item => item.id === id);
    if (!record) return { ok: false, reason: 'unknown-plan' };
    if (record.status !== 'planning') return { ok: false, reason: 'plan-' + record.status };
    const result = await run(file, record, 'plan', {
      task: buildPlanTask({ plan: record, workspace: workspaceOf(file), agentId: options.agentId, docsDir }),
      config: planConfig(),
      timeoutMs: options.opencode?.planTimeoutMs ?? 15 * 60 * 1000,
    });
    const parsed = result.ok ? parsePlan(result.text) : result;
    // A second opinion before the owner sees the plan. It only advises: a failed review never blocks the plan.
    let review = null;
    if (parsed.ok && parsed.value.kind !== 'none' && options.review) {
      const outcome = await Promise.resolve(options.review({ plan: record, current: parsed.value, workspace: workspaceOf(file),
        workDir: workDirOf(file, record, 'review') })).catch(() => ({ ok: false, reason: 'claude-failed' }));
      review = outcome.ok ? outcome.value : { advice: 'none', failure: outcome.reason };
    }
    const final = update(file, id, parsed.ok
      ? { status: parsed.value.kind === 'none' ? 'closed' : 'awaiting-owner', current: parsed.value, review, reason: null }
      : { status: 'failed', reason: parsed.reason });
    return { ok: parsed.ok, reason: parsed.ok ? null : parsed.reason, plan: final };
  };

  /** The owner tapped Approve, or the reviewer found the plan safe: apply the current plan. */
  const approve = async (id, by = 'owner') => {
    const file = storeFile();
    if (!file || !ID.test(id)) return { ok: false, reason: 'unknown-plan' };
    const record = read(file).plans.find(item => item.id === id);
    if (!record) return { ok: false, reason: 'unknown-plan' };
    if (record.status !== 'awaiting-owner') return { ok: false, reason: 'plan-' + record.status };
    if (!lock.take(id)) return { ok: false, reason: 'action-busy' };
    try {
      update(file, id, { status: 'running', approvedBy: by, startedAt: new Date(now()).toISOString() });
      const backupDir = path.join(homeDir, '.openclaw', 'backups', 'dna-actions', id);
      const result = await run(file, record, 'apply', {
        task: buildApplyTask({ plan: record, workspace: workspaceOf(file), agentId: options.agentId, backupDir, docsDir, by,
          workDir: workDirOf(file, record, 'apply') }),
        config: applyConfig(workspaceOf(file)),
        timeoutMs: options.opencode?.timeoutMs ?? 30 * 60 * 1000,
        auto: true,
      });
      const report = result.ok ? parseReport(result.text) : result;
      const status = report.ok ? (report.value.done ? 'done' : 'not-done') : 'failed';
      const final = update(file, id, {
        status, endedAt: new Date(now()).toISOString(),
        report: report.ok ? report.value : null, reason: report.ok ? null : report.reason,
      });
      if (status === 'done') recordGuardrail(file, final, backupDir);
      return { ok: true, plan: final, backupDir };
    } finally {
      lock.release(id);
    }
  };

  // Every applied remedy is listed with what it protects, where it lives and how to undo it.
  // The daily maintenance checks it on the live system and asks the owner to review it after a week.
  const recordGuardrail = (file, plan, backupDir) => {
    const storeDir = path.dirname(file);
    try {
      const value = readRegistry(storeDir);
      value.items = value.items.filter(item => item.id !== plan.id);
      value.items.push({
        id: plan.id, kind: plan.kind, at: plan.endedAt, status: plan.report.fixedLive ? 'active' : 'pending',
        sessionKey: plan.sessionKey, problem: plan.current.problem,
        instruction: plan.file ? { file: plan.file, quote: plan.quote } : null,
        fixedLive: plan.report.fixedLive, changes: plan.report.changes, pr: plan.report.pr,
        rollback: plan.report.rollbackSteps || plan.report.rollback, backupDir,
        check: plan.current.check, summary: plan.report.summary, approvedBy: plan.approvedBy,
        // Kept so a remedy that stopped working can be applied again without a new plan.
        incident: { kind: plan.kind, file: plan.file, quote: plan.quote, summary: plan.summary, cause: plan.cause,
          facts: plan.facts, action: plan.action },
        plan: plan.current,
        reviewBy: reviewDate(now()),
      });
      writeRegistry(storeDir, value);
    } catch { /* the plan record still holds the report */ }
  };

  /** Runs left 'running' by a gateway restart can never finish: mark them failed. */
  const sweep = (maxAgeMs = (options.opencode?.timeoutMs ?? 30 * 60 * 1000) + 30 * 60 * 1000) => {
    const file = storeFile();
    if (!file) return 0;
    const store = read(file);
    let count = 0;
    for (const plan of store.plans) {
      if (plan.status === 'running' && !lock.holds(plan.id) &&
          now() - Date.parse(plan.startedAt ?? plan.at) > maxAgeMs) {
        Object.assign(plan, { status: 'failed', reason: 'interrupted', endedAt: new Date(now()).toISOString() });
        count += 1;
      }
    }
    if (count) write(file, store);
    return count;
  };

  /**
   * What the reviewer's answer allows without the owner. The last plan, and any plan after
   * the owner has stepped in, go to the owner whatever the reviewer says.
   * @returns {'approve'|'replan'|'owner'}
   */
  const decision = plan => {
    const review = plan?.review;
    if (!options.decide || plan?.status !== 'awaiting-owner' || !review) return 'owner';
    if (plan.revisions.some(item => item.by !== 'claude')) return 'owner';
    if (review.advice === 'approve' && review.risky === false) return 'approve';
    if (review.advice === 'reject' && review.objections && plan.revisions.length < MAX_REVISIONS - 1) return 'replan';
    return 'owner';
  };

  /** The reviewer rejected the plan: back to the planner with its objections. */
  const decline = id => {
    const file = storeFile();
    if (!file || decision(get(id)) !== 'replan') return { ok: false, reason: 'not-declinable' };
    const final = update(file, id, plan => ({
      revisions: [...plan.revisions, { plan: plan.current, feedback: clip(plan.review.objections, 1000), by: 'claude' }],
      current: null, review: null, status: 'planning',
    }));
    return { ok: true, plan: final };
  };

  /** Owner tapped Reject: wait for feedback. */
  const reject = id => {
    const file = storeFile();
    if (!file || !ID.test(id)) return { ok: false, reason: 'unknown-plan' };
    const record = read(file).plans.find(item => item.id === id);
    if (!record) return { ok: false, reason: 'unknown-plan' };
    if (record.status !== 'awaiting-owner') return { ok: false, reason: 'plan-' + record.status };
    update(file, id, { status: 'awaiting-feedback', feedbackUntil: new Date(now() + FEEDBACK_TTL_MS).toISOString() });
    return { ok: true };
  };

  /** The plan waiting for the owner's feedback right now, if any. */
  const awaitingFeedback = () => {
    const file = storeFile();
    if (!file) return null;
    return read(file).plans.find(item => item.status === 'awaiting-feedback' &&
      Date.parse(item.feedbackUntil) >= now()) ?? null;
  };

  /** Owner feedback after a rejection: plan again, or close. */
  const feedback = (id, text) => {
    const file = storeFile();
    if (!file) return { ok: false, reason: 'unknown-plan' };
    const cancel = /^\s*(отмена|отменить|ничего|не надо|стоп|cancel|stop)(?=$|[\s.,!])/iu.test(text);
    const agree = /^\s*(соглас(ен|на)|agree)[\s.!]*$/iu.test(text);
    const final = update(file, id, plan => {
      // The owner can hand the reviewer's objections to the planner with one word.
      const said = agree && plan.review?.objections
        ? 'The owner agrees with the independent reviewer (Claude): ' + plan.review.objections : text;
      const revisions = [...plan.revisions, { plan: plan.current, feedback: clip(said, 1000) }];
      const exhausted = revisions.length >= MAX_REVISIONS;
      return { revisions, feedbackUntil: null, current: null, review: null,
        status: cancel || exhausted ? 'closed' : 'planning', reason: exhausted && !cancel ? 'revisions-exhausted' : null };
    });
    return { ok: Boolean(final), plan: final, replan: final?.status === 'planning' };
  };

  const get = id => {
    const file = storeFile();
    return file && ID.test(id) ? read(file).plans.find(item => item.id === id) ?? null : null;
  };

  return { propose, plan, decision, decline, approve, reject, awaitingFeedback, feedback, get, sweep, lock };
}

const defaultDocsDir = homeDir => path.join(homeDir, 'AppData', 'Roaming', 'npm', 'node_modules', 'openclaw', 'docs');

/** A single-holder lock for runs that may change the system. */
const createLock = () => {
  let holder = null;
  return {
    take: id => { if (holder) return false; holder = id; return true; },
    release: id => { if (holder === id) holder = null; },
    holds: id => holder === id,
    busy: () => holder !== null,
  };
};

module.exports = { createActions, createLock, buildPlanTask, buildApplyTask, parsePlan, parseReport, applyConfig,
  planConfig, defaultDocsDir, SKILL };
