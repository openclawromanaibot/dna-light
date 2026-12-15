'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analyzeIncident,
  buildInstructionPrompt,
  isIncidentMessage,
  parseInstruction,
} = require('../src/incident');

test('detects supported markers as whole words', () => {
  for (const marker of ['incident', 'incendent', 'инцидент', 'инцендент', 'инциндент']) {
    assert.equal(isIncidentMessage('Please review this ' + marker), true);
  }
  assert.equal(isIncidentMessage('incidents are tracked'), false);
  assert.equal(isIncidentMessage('ordinary message'), false);
});

test('prompt contains only the owner message and corresponding log', () => {
  const prompt = buildInstructionPrompt({ message: 'incident: retry failed', log: 'ERROR timeout' });
  assert.match(prompt, /incident: retry failed/);
  assert.match(prompt, /ERROR timeout/);
  assert.doesNotMatch(prompt, /full conversation history/i);
});

test('redacts common credentials and personal identifiers from prompt input', () => {
  const prompt = buildInstructionPrompt({
    message: 'incident reported by person@example.com',
    log: 'Authorization: Bearer abc.def.ghi\\napi_key=secret-value',
  });
  assert.doesNotMatch(prompt, /person@example\\.com|abc\\.def\\.ghi|secret-value/);
  assert.match(prompt, /\\[REDACTED\\]/);
});

test('rejects malformed and empty model output', () => {
  assert.equal(parseInstruction('not json').ok, false);
  assert.equal(parseInstruction({ instruction: '' }).ok, false);
  assert.equal(parseInstruction({ instruction: 'Use bounded retries.' }).ok, true);
  assert.equal(parseInstruction({ instruction: 'x', extra: true }).ok, false);
});

test('uses exactly one model call for a marked incident', async () => {
  let calls = 0;
  const result = await analyzeIncident({
    message: 'incident: timeout recurred',
    log: 'request timed out',
    complete: async request => {
      calls += 1;
      assert.equal(request.messages.length, 1);
      return { instruction: 'Record the timeout and retry within the documented limit.' };
    },
  });

  assert.equal(calls, 1);
  assert.equal(result.ok, true);
});

test('does not call the model without a marker', async () => {
  let calls = 0;
  const result = await analyzeIncident({
    message: 'ordinary message',
    log: 'log',
    complete: async () => {
      calls += 1;
      return { instruction: 'Never used.' };
    },
  });

  assert.equal(calls, 0);
  assert.equal(result.reason, 'incident-marker-missing');
});
