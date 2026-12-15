'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { runOpenCode, extractJson, finalText } = require('../src/opencode');

const fakeSpawn = ({ lines = [], code = 0, hang = false, calls }) => (command, args, options) => {
  calls.push({ command, args, options });
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  if (!hang) setImmediate(() => { child.stdout.emit('data', lines.join('\n')); child.emit('close', code); });
  return child;
};
const event = text => JSON.stringify({ type: 'text', part: { text } });

test('passes the task as a file and the policy through OPENCODE_CONFIG_CONTENT', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-oc-'));
  const calls = [];
  try {
    const result = await runOpenCode({ task: 'TASK', config: { permission: { edit: 'deny' } }, cwd: workDir, workDir,
      title: 't', timeoutMs: 5000, command: 'oc', spawn: fakeSpawn({ lines: ['noise', event('first'), event('final {"a":1}')], calls }) });
    assert.deepEqual(result, { ok: true, text: 'final {"a":1}' });
    assert.equal(fs.readFileSync(path.join(workDir, 'task.md'), 'utf8'), 'TASK');
    assert.deepEqual(JSON.parse(calls[0].options.env.OPENCODE_CONFIG_CONTENT), { permission: { edit: 'deny' } });
    assert.ok(calls[0].args.includes('--standalone') && !calls[0].args.includes('--auto'));
    assert.ok(calls[0].args.includes(path.join(workDir, 'task.md')));
  } finally { fs.rmSync(workDir, { recursive: true, force: true }); }
});

test('timeouts and empty answers fail closed', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-light-oc-'));
  try {
    const timeout = await runOpenCode({ task: 'x', config: {}, cwd: workDir, workDir, title: 't', timeoutMs: 20,
      command: 'oc', spawn: fakeSpawn({ hang: true, calls: [] }) });
    assert.deepEqual(timeout, { ok: false, reason: 'opencode-timeout' });
    const empty = await runOpenCode({ task: 'x', config: {}, cwd: workDir, workDir, title: 't', timeoutMs: 5000,
      command: 'oc', spawn: fakeSpawn({ lines: [], code: 1, calls: [] }) });
    assert.deepEqual(empty, { ok: false, reason: 'opencode-failed' });
  } finally { fs.rmSync(workDir, { recursive: true, force: true }); }
});

test('extracts the last JSON object from prose', () => {
  assert.deepEqual(extractJson('Here:\n```json\n{"a":{"b":1},"c":"}"}\n```\nthanks'), { a: { b: 1 }, c: '}' });
  assert.equal(extractJson('no json'), null);
  assert.equal(finalText(''), '');
});
