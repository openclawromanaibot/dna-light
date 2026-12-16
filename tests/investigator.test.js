'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildInvestigationTask, parseVerdict, investigatorConfig } = require('../src/investigator');

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-inv-'));
fs.mkdirSync(path.join(workspace, 'skills', 'hh-run-status'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'skills', 'hh-run-status', 'SKILL.md'),
  '# x\n3. **Read the stage from state,\n   never from the scripts.** Per-direction state.\n');
test.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

const context = { targets: [{ slug: 'brief-communication', description: 'Reply style' }], earlier: [] };
const answer = value => 'Investigation done.\n```json\n' + JSON.stringify(value) + '\n```';
const base = { summary: 'Claw said the run crashed on hour 5.', cause: 'Stale lock.', facts: ['boot 12:40 (facts)'] };

test('read-only investigator: no shell, edits, grep or web; credentials unreadable', () => {
  const { permission } = investigatorConfig();
  for (const tool of ['edit', 'shell', 'grep', 'webfetch', 'websearch', 'task']) assert.equal(permission[tool], 'deny', tool);
  assert.equal(permission.read['*'], 'allow');
  assert.equal(permission.read['*.env'], 'deny');
  assert.equal(permission.read['*openclaw.json*'], 'deny');
});

test('the task names the evidence sources and the four verdicts', () => {
  const task = buildInvestigationTask({ message: 'incident: false report token=abc', turnLog: 'turn', facts: 'boot: x',
    workspace, logPath: 'C:\\logs\\openclaw-2026-12-15.log', agentId: 'main', context });
  for (const part of ['rule-violated', 'missing-rule', 'defect', 'unclear', 'C:\\logs\\openclaw-2026-12-15.log',
    path.join(workspace, 'AGENTS.md'), 'boot: x', 'brief-communication']) assert.ok(task.includes(part), part);
  assert.doesNotMatch(task, /token=abc/);
});

test('a violation counts only with a verbatim quote from a workspace file', () => {
  const ok = parseVerdict(answer({ ...base, verdict: 'rule-violated', rule: null,
    violated: { file: 'skills/hh-run-status/SKILL.md', quote: 'Read the stage from state, never from the scripts.' } }), { workspace, context });
  assert.equal(ok.value.verdict, 'rule-violated');
  assert.equal(ok.value.violated.file, 'skills/hh-run-status/SKILL.md');

  for (const violated of [
    { file: 'skills/hh-run-status/SKILL.md', quote: 'Always restart the gateway after every run.' },
    { file: '../outside.md', quote: 'Read the stage from state, never from the scripts.' },
    { file: 'skills/hh-run-status/SKILL.md', quote: 'state' },
    null,
  ]) {
    const result = parseVerdict(answer({ ...base, verdict: 'rule-violated', violated, rule: null }), { workspace, context });
    assert.equal(result.value.verdict, 'unclear', JSON.stringify(violated));
    assert.match(result.value.cause, /could not be verified/);
  }
});

test('a missing rule is validated like any L2 rule', () => {
  const good = parseVerdict(answer({ ...base, verdict: 'missing-rule', violated: null,
    rule: { skill: 'brief-communication', instruction: 'Say what is verified.', recurrenceOf: '' } }), { workspace, context });
  assert.deepEqual(good.value.rule, { skill: 'brief-communication', instruction: 'Say what is verified.', recurrenceOf: '' });
  const outside = parseVerdict(answer({ ...base, verdict: 'missing-rule', violated: null,
    rule: { skill: 'hh-run-status', instruction: 'x', recurrenceOf: '' } }), { workspace, context });
  assert.equal(outside.value.rule, null);
  assert.equal(outside.value.ruleError, 'skill-not-authorized');
});

test('malformed answers are rejected', () => {
  for (const text of ['no json here', answer({ verdict: 'guess', summary: 'x' }), answer({ verdict: 'defect', summary: '' })]) {
    assert.equal(parseVerdict(text, { workspace, context }).ok, false);
  }
  const defect = parseVerdict(answer({ ...base, verdict: 'defect', facts: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }), { workspace, context });
  assert.equal(defect.value.facts.length, 8);
});
