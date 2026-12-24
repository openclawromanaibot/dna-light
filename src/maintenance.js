'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { extractJson } = require('./opencode');
const { redactSensitive } = require('./incident');
const { gatewayLogPath } = require('./facts');
const { readRegistry, updateItem, writeRegistry, writeJson, reviewDate, LIVE, DAY_MS } = require('./registry');
const { buildApplyTask, parseReport, applyConfig, planConfig, defaultDocsDir, SKILL } = require('./actions');

const WEEK_MS = 7 * DAY_MS;
const MAX_CHECKS = 5;
const KEEP_CONFIG_BACKUPS = 3;
const ID = /^[a-f0-9]{8}$/;
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const PROBE_LIMIT = 6000;

const clip = (value, limit) => redactSensitive(typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim()
  .slice(0, limit);
const localDate = date => date.toLocaleDateString('sv-SE');

/**
 * What the running system reports about itself, collected by the plugin with
 * fixed read-only commands (no shell, no model-chosen commands).
 * @returns {Promise<string>}
 */
const probeLive = ({ prs = [], homeDir = os.homedir(), execFile = childProcess.execFile } = {}) => {
  const openclaw = path.join(homeDir, 'AppData', 'Roaming', 'npm', 'node_modules', 'openclaw', 'openclaw.mjs');
  const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
  const one = (label, file, args) => new Promise(resolve => {
    execFile(file, args, { timeout: 120_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env }, (error, stdout) => {
      const text = redactSensitive(String(stdout || '')).slice(0, PROBE_LIMIT).trim();
      resolve('### `' + label + '`\n' + (text || '(no output)') + (error ? '\n(exit: ' + (error.code ?? 'error') + ')' : ''));
    });
  });
  return Promise.all([
    one('openclaw hooks list', process.execPath, [openclaw, 'hooks', 'list']),
    one('openclaw plugins list', process.execPath, [openclaw, 'plugins', 'list']),
    ...prs.filter(url => PR_URL.test(url)).slice(0, MAX_CHECKS)
      .map(url => one('gh pr view ' + url, 'gh', ['pr', 'view', url, '--json', 'state,mergedAt,closedAt,headRefName'])),
  ]).then(parts => parts.join('\n\n'));
};

const describe = item => [
  'Remedy `' + item.id + '` (' + item.kind + '), applied ' + item.at + '. Registry status: **' + item.status + '**.',
  'Problem it addresses: ' + item.problem,
  item.instruction ? 'Instruction it enforces, in `' + item.instruction.file + '`: ' + item.instruction.quote : '',
  'What was done: ' + (item.summary || '(no summary)'),
  'Changes: ' + JSON.stringify(item.changes ?? []),
  item.pr ? 'Pull request: ' + item.pr : '',
  item.check ? 'Agreed check: ' + item.check : '',
  item.rollback ? 'Rollback steps: ' + item.rollback : '',
  item.backupDir ? 'Backups: `' + item.backupDir + '`' : '',
].filter(Boolean);

/** What the previous daily check saw, so a new one does not judge the same evidence again. */
const lastCheckLines = item => {
  // An unusable check in between must not erase it. Entries written before lastKnown existed fall back.
  const known = item.lastKnown ?? { state: item.lastState, at: item.lastCheck, note: item.lastNote };
  return known.at && ['fixed', 'pending'].includes(known.state) ? [
    '', '## Previous check', known.at + ': **' + known.state + '**. ' + clip(known.note, 300)] : [];
};

/** The answer says that the remedy is not in effect although it was. */
const stopped = (verdict, item) => verdict?.state === 'lost' || (verdict?.state === 'pending' && item.status === 'active');

const buildVerifyTask = ({ item, probe, logPath, docsDir, doubt = '' }) => [
  '# DNA remediation - phase: verify',
  '',
  'Load the skill `' + SKILL + '` and follow its verify phase. You can only read files.',
  'Gateway log: `' + logPath + '`. OpenClaw docs: `' + docsDir + '`.',
  '',
  '## Remedy',
  ...describe(item),
  ...lastCheckLines(item),
  ...(doubt ? ['', '## Confirm before the owner is told',
    'Another check just now said that this remedy is not in effect: ' + clip(doubt, 300),
    'Check that claim on your own. If you cannot prove it, the answer is `' +
      (item.status === 'active' ? 'fixed' : 'pending') + '`, the state it had.'] : []),
  '',
  '## What the running system reports now (collected just before this task)',
  probe,
].join('\n');

const buildRollbackTask = ({ item, docsDir }) => [
  '# DNA remediation - phase: rollback',
  '',
  'Load the skill `' + SKILL + '` and follow its rollback phase. The owner asked to undo this remedy.',
  'OpenClaw docs: `' + docsDir + '`.',
  '',
  '## Remedy',
  ...describe(item),
].join('\n');

const parseVerify = text => {
  const value = extractJson(text);
  if (!value || !['fixed', 'pending', 'lost', 'dropped'].includes(value.state)) return null;
  return { state: value.state, summary: clip(value.summary, 300) };
};

const parseRollback = text => {
  const value = extractJson(text);
  if (!value || typeof value.done !== 'boolean') return null;
  return { done: value.done, summary: clip(value.summary, 400) };
};

/** Remove a tree without following links (a junction inside a clone must not take its target with it). */
const removeTree = target => {
  let bytes = 0;
  const walk = entry => {
    const stat = fs.lstatSync(entry);
    if (stat.isSymbolicLink()) {
      try { fs.unlinkSync(entry); } catch { fs.rmdirSync(entry); }
    } else if (stat.isDirectory()) {
      for (const name of fs.readdirSync(entry)) walk(path.join(entry, name));
      fs.rmdirSync(entry);
    } else {
      bytes += stat.size;
      fs.unlinkSync(entry);
    }
  };
  walk(target);
  return bytes;
};

const listDir = dir => {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
};
const mtimeOf = file => { try { return fs.lstatSync(file).mtimeMs; } catch { return 0; } };

/**
 * Daily: every remedy that changes the system is checked on the live path; the
 * owner hears when a pending one starts working, when one stops working, and a
 * week after it took effect. Weekly: leftovers are removed.
 * @param {{storeDir:()=>string|null, runOpenCode:Function, actions:{sweep:Function, lock:object},
 *   probe?:Function, now?:()=>number, homeDir?:string, docsDir?:string, pluginDir?:string, dailyHour?:number,
 *   opencode?:{command?:string,model?:string,timeoutMs?:number,planTimeoutMs?:number}}} options
 */
function createMaintenance(options) {
  const now = options.now ?? Date.now;
  const homeDir = options.homeDir ?? os.homedir();
  const docsDir = options.docsDir ?? defaultDocsDir(homeDir);
  const probe = options.probe ?? (input => probeLive({ ...input, homeDir }));
  const dailyHour = options.dailyHour ?? 10;
  const { lock } = options.actions;

  const workspaceOf = storeDir => path.resolve(storeDir, '..', '..');
  const run = (storeDir, item, phase, { again = false, ...input }) => options.runOpenCode({
    ...input,
    cwd: phase === 'verify' ? workspaceOf(storeDir) : homeDir,
    workDir: path.join(storeDir, 'opencode', phase + '-' + item.id + '-' + localDate(new Date(now())) + (again ? '-again' : '')),
    title: 'dna-' + phase + '-' + item.id,
    model: options.opencode?.model,
    command: options.opencode?.command,
  });

  /** One read-only check of a remedy; null when it gave no usable answer. */
  const verify = async (storeDir, item, live, doubt) => {
    const result = await run(storeDir, item, 'verify', {
      again: Boolean(doubt),
      task: buildVerifyTask({ item, probe: live, logPath: gatewayLogPath(homeDir), docsDir, doubt }),
      config: planConfig(), timeoutMs: options.opencode?.planTimeoutMs ?? 15 * 60 * 1000,
    }).catch(() => ({ ok: false }));
    return result.ok ? parseVerify(result.text) : null;
  };

  const daily = async storeDir => {
    options.actions.sweep();
    const events = [];
    const checked = readRegistry(storeDir).items.filter(item => ['active', 'pending'].includes(item.status))
      .slice(0, MAX_CHECKS);
    if (checked.length) {
      const live = await probe({ prs: checked.map(item => item.pr).filter(Boolean) });
      for (const item of checked) {
        let verdict = await verify(storeDir, item, live);
        // One model answer is not enough to alarm the owner: a second check must agree.
        if (stopped(verdict, item)) verdict = await verify(storeDir, item, live, verdict.summary || 'no reason given');
        const at = new Date(now()).toISOString();
        if (!verdict) {
          updateItem(storeDir, item.id, { lastCheck: at, lastState: 'unknown' });
          continue;
        }
        const patch = { lastCheck: at, lastState: verdict.state, lastNote: verdict.summary,
          lastKnown: { state: verdict.state, at, note: verdict.summary } };
        let type = null;
        if (verdict.state === 'fixed' && item.status === 'pending') {
          Object.assign(patch, { status: 'active', fixedLive: true, reviewBy: reviewDate(now()), reviewAsked: null });
          type = 'fixed';
        } else if (verdict.state === 'dropped') {
          Object.assign(patch, { status: 'removed', removedAt: at });
          type = 'dropped';
        } else if (stopped(verdict, item)) {
          Object.assign(patch, { status: 'lost' });
          type = 'lost';
        }
        const updated = updateItem(storeDir, item.id, patch);
        if (type && updated) events.push({ type, item: updated, summary: verdict.summary });
      }
    }
    const today = new Date(now()).toISOString().slice(0, 10);
    for (const item of readRegistry(storeDir).items) {
      if (['active', 'pending'].includes(item.status) && item.reviewBy && item.reviewBy <= today &&
          item.reviewAsked !== item.reviewBy) {
        const updated = updateItem(storeDir, item.id, { reviewAsked: item.reviewBy });
        events.push({ type: 'review', item: updated });
      }
    }
    return events;
  };

  /** Weekly cleanup of what nothing needs any more. Deterministic, no model. */
  const cleanup = storeDir => {
    const cutoff = now() - WEEK_MS;
    let count = 0;
    let bytes = 0;
    const drop = target => {
      try { bytes += removeTree(target); count += 1; } catch { /* in use or gone: next week */ }
    };

    // Remedies withdrawn or undone more than a week ago leave the registry.
    const registry = readRegistry(storeDir);
    const kept = registry.items.filter(item => LIVE.includes(item.status) ||
      Date.parse(item.removedAt ?? item.withdrawnAt ?? item.at) >= cutoff);
    if (kept.length !== registry.items.length) {
      count += registry.items.length - kept.length;
      writeRegistry(storeDir, { ...registry, items: kept });
    }
    const needed = new Set(kept.filter(item => LIVE.includes(item.status)).map(item => item.id));

    // Backups only matter while their remedy can still be undone.
    const backups = path.join(homeDir, '.openclaw', 'backups', 'dna-actions');
    for (const entry of listDir(backups)) {
      const target = path.join(backups, entry.name);
      const id = entry.name.slice(0, 8);
      if (!needed.has(id) && !lock.holds(id) && mtimeOf(target) < now() - DAY_MS) drop(target);
    }

    // OpenCode work folders (tasks, outputs, clones) older than a week.
    const work = path.join(storeDir, 'opencode');
    for (const entry of listDir(work)) {
      const target = path.join(work, entry.name);
      const id = (/-([a-f0-9]{8})-/.exec(entry.name) ?? [])[1];
      if (!(id && lock.holds(id)) && mtimeOf(target) < cutoff) drop(target);
    }

    // Older dna-light builds: keep the running one and the newest other one (for a quick rollback).
    const current = options.pluginDir ? path.resolve(options.pluginDir, '..', '..') : '';
    if (/-dna-light-[0-9a-f]{8}$/.test(current)) {
      const dist = path.dirname(current);
      const builds = listDir(dist).filter(entry => entry.isDirectory() && /-dna-light-[0-9a-f]{8}$/.test(entry.name))
        .map(entry => path.join(dist, entry.name)).filter(dir => path.resolve(dir) !== current)
        .sort((a, b) => mtimeOf(b) - mtimeOf(a));
      for (const dir of builds.slice(1)) drop(dir);
    }

    // Config copies made by dna-light deploys: the newest three stay.
    const configBackups = path.join(homeDir, '.openclaw', 'backups');
    const copies = listDir(configBackups).filter(entry => entry.isFile() &&
      entry.name.startsWith('openclaw.json.before-dna-light-'))
      .map(entry => path.join(configBackups, entry.name)).sort((a, b) => mtimeOf(b) - mtimeOf(a));
    for (const file of copies.slice(KEEP_CONFIG_BACKUPS)) drop(file);

    return { count, bytes };
  };

  /** Called by the host scheduler (hourly): the daily check after dailyHour, the cleanup every 7 days. */
  const tick = async () => {
    const storeDir = options.storeDir();
    if (!storeDir) return [];
    const stateFile = path.join(storeDir, 'maintenance.json');
    let state;
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) ?? {}; } catch { state = {}; }
    const date = new Date(now());
    const events = [];
    if (state.lastDaily !== localDate(date) && date.getHours() >= dailyHour) {
      state.lastDaily = localDate(date);
      writeJson(stateFile, state);
      events.push(...await daily(storeDir));
    }
    if (!lock.busy() && (!state.lastWeekly || now() - Date.parse(state.lastWeekly) >= WEEK_MS)) {
      state.lastWeekly = date.toISOString();
      writeJson(stateFile, state);
      const result = cleanup(storeDir);
      if (result.count) events.push({ type: 'cleanup', ...result });
    }
    return events;
  };

  const find = id => {
    const storeDir = options.storeDir();
    if (!storeDir || !ID.test(id)) return { storeDir, item: null };
    return { storeDir, item: readRegistry(storeDir).items.find(entry => entry.id === id) ?? null };
  };

  /** Owner: keep it. A working remedy is no longer reviewed; a pending one is asked about again in a week. */
  const keep = id => {
    const { storeDir, item } = find(id);
    if (!item || !['active', 'pending'].includes(item.status)) return { ok: false, item };
    const patch = item.status === 'active' ? { reviewBy: null, keptAt: new Date(now()).toISOString() }
      : { reviewBy: reviewDate(now()) };
    return { ok: true, item: updateItem(storeDir, id, patch) };
  };

  /** Owner: forget a remedy that stopped working (nothing is changed on the system). */
  const forget = id => {
    const { storeDir, item } = find(id);
    if (!item || !['lost', 'pending'].includes(item.status)) return { ok: false, item };
    return { ok: true, item: updateItem(storeDir, id, { status: 'removed', removedAt: new Date(now()).toISOString() }) };
  };

  /** Owner: undo a remedy (restore backups, close its open pull request). */
  const undo = async id => {
    const { storeDir, item } = find(id);
    if (!item || !LIVE.includes(item.status)) return { ok: false, reason: 'not-undoable', item };
    if (!lock.take(id)) return { ok: false, reason: 'action-busy', item };
    try {
      const result = await run(storeDir, item, 'rollback', {
        task: buildRollbackTask({ item, docsDir }), config: applyConfig(workspaceOf(storeDir)),
        timeoutMs: options.opencode?.timeoutMs ?? 30 * 60 * 1000, auto: true,
      }).catch(() => ({ ok: false }));
      const report = result.ok ? parseRollback(result.text) : null;
      if (!report) return { ok: false, reason: result.reason ?? 'invalid-rollback-report', item };
      const at = new Date(now()).toISOString();
      const updated = updateItem(storeDir, id, report.done ? { status: 'removed', removedAt: at, lastNote: report.summary }
        : { lastNote: report.summary });
      return { ok: true, done: report.done, summary: report.summary, item: updated };
    } finally {
      lock.release(id);
    }
  };

  /** Owner: apply a remedy that stopped working again, with the plan approved before. */
  const redo = async id => {
    const { storeDir, item } = find(id);
    if (!item || item.status !== 'lost' || !item.plan) return { ok: false, reason: 'not-redoable', item };
    if (!lock.take(id)) return { ok: false, reason: 'action-busy', item };
    try {
      const stamp = localDate(new Date(now()));
      const backupDir = path.join(homeDir, '.openclaw', 'backups', 'dna-actions', id, 'redo-' + stamp);
      const record = { ...(item.incident ?? { kind: item.kind, summary: item.problem, cause: '', facts: [] }),
        id, current: item.plan, revisions: [] };
      const result = await run(storeDir, item, 'redo', {
        task: buildApplyTask({ plan: record, workspace: workspaceOf(storeDir), agentId: options.agentId, backupDir,
          docsDir, workDir: path.join(storeDir, 'opencode', 'redo-' + id + '-' + stamp) }),
        config: applyConfig(workspaceOf(storeDir)), timeoutMs: options.opencode?.timeoutMs ?? 30 * 60 * 1000, auto: true,
      }).catch(() => ({ ok: false }));
      const report = result.ok ? parseReport(result.text) : { ok: false, reason: result.reason ?? 'opencode-failed' };
      if (!report.ok) return { ok: false, reason: report.reason, item };
      const value = report.value;
      const updated = updateItem(storeDir, id, value.done ? {
        status: value.fixedLive ? 'active' : 'pending', fixedLive: value.fixedLive, summary: value.summary,
        changes: value.changes, pr: value.pr || item.pr, rollback: value.rollbackSteps || value.rollback || item.rollback,
        reviewBy: reviewDate(now()), reviewAsked: null, lastKnown: null, lastState: null, redoneAt: new Date(now()).toISOString(),
      } : { lastNote: value.summary });
      return { ok: true, done: value.done, fixedLive: value.fixedLive, summary: value.summary, pr: value.pr, item: updated };
    } finally {
      lock.release(id);
    }
  };

  const get = id => find(id).item;

  return { tick, daily, cleanup, keep, forget, undo, redo, get };
}

module.exports = { createMaintenance, probeLive, buildVerifyTask, buildRollbackTask, parseVerify, parseRollback,
  removeTree };
