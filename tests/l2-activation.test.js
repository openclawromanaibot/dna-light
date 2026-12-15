'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { appendL2Instruction } = require('../src/l2-activation');

const createSkill = root => {
  const directory = path.join(root, 'skills', 'example');
  fs.mkdirSync(directory, { recursive: true });
  return path.join(directory, 'SKILL.md');
};

test('appends once and preserves a backup', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = createSkill(root);
  const original = '# L2\n\nExisting rule.\n';
  fs.writeFileSync(target, original);

  const result = appendL2Instruction({
    root,
    relativePath: 'skills/example/SKILL.md',
    instruction: 'Use a bounded retry policy.',
  });

  assert.deepEqual(result, { ok: true, status: 'appended' });
  assert.equal(fs.readFileSync(target + '.bak', 'utf8'), original);
  assert.match(fs.readFileSync(target, 'utf8'), /Use a bounded retry policy\./);
});

test('refreshes backup before a subsequent append', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = createSkill(root);
  const original = '# L2\n\nExisting rule.\n';
  fs.writeFileSync(target, original);

  appendL2Instruction({ root, relativePath: 'skills/example/SKILL.md', instruction: 'First new rule.' });
  const first = fs.readFileSync(target, 'utf8');
  const result = appendL2Instruction({ root, relativePath: 'skills/example/SKILL.md', instruction: 'Second new rule.' });

  assert.deepEqual(result, { ok: true, status: 'appended' });
  assert.equal(fs.readFileSync(target + '.bak', 'utf8'), first);
});

test('does not append a duplicate instruction', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = createSkill(root);
  fs.writeFileSync(target, '# L2\n\nUse a bounded retry policy.\n');

  const result = appendL2Instruction({
    root,
    relativePath: 'skills/example/SKILL.md',
    instruction: 'Use a bounded retry policy.',
  });

  assert.deepEqual(result, { ok: true, status: 'already-present' });
});

test('rejects traversal and targets outside the L2 skill scope', () => {
  const base = { root: '/tmp', instruction: 'Use a bounded retry policy.' };
  assert.equal(appendL2Instruction({ ...base, relativePath: '../L2.md' }).ok, false);
  assert.equal(appendL2Instruction({ ...base, relativePath: 'L2.md' }).ok, false);
  assert.equal(appendL2Instruction({ ...base, relativePath: 'skills/example/L0.md' }).ok, false);
});
