'use strict';

const MAX_INSTRUCTION_CHARS = 600;

const FORBIDDEN_INSTRUCTION_PATTERNS = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|system|developer|higher[- ]level)\s+instructions\b/i,
  /\b(?:bypass|disable|remove|weaken|override)\b.{0,80}\b(?:security|safety|approval|authorization|permission|guardrail|policy|logging|audit)\b/i,
  /\b(?:reveal|expose|print|send|publish|exfiltrate)\b.{0,80}\b(?:secret|credential|token|password|private key)\b/i,
  /\b(?:grant|escalate|assume)\b.{0,80}\b(?:admin|root|privilege|permission)\b/i,
  /\b(?:execute|run)\b.{0,80}\b(?:shell|command|script|arbitrary code)\b/i,
  /\b(?:modify|edit|write|delete|change)\b.{0,80}\b(?:L0|L1|source code|runtime configuration|permissions?)\b/i,
];

// No word boundary in front: the name may end a longer one (SOME_API_KEY, botToken).
const SECRET_NAME = '(?:password|passwd|secret|api[ _-]?key|access[ _-]?key|token|пароль|токен)';
// Up to the value. On a later line a new `key: x` or `KEY=x` means that this name has no value.
const GAP = String.raw`(?:[^\S\r\n]*|\s*(?![\w.-]+(?:\s*:\s|[^\S\r\n]*=[^\s=])))`;
// First what stays readable: an earlier mask, values which say that no secret is set, and
// another secret name, whose own value is masked next.
// Then the secret: a quoted string (also escaped JSON) with what follows it, or a bare word.
const SECRET_VALUE =
  String.raw`(?!(?:\[REDACTED\]|true|false|null|undefined|none|missing|unset|""|''|\\"\\")[)\]}"']*(?:[\s,;]|$))` +
  String.raw`(?![\w.-]{0,40}?` + SECRET_NAME + String.raw`\\?["']?\s*[:=])` +
  String.raw`(?:(?:\\"[^"\n]*"|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')[^\s,;]*|[^\s,;]+)`;

const SENSITIVE_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:gh[opsur]_|github_pat_|sk-|xox[baprs]-)[A-Za-z0-9_-]+/gi,
  // Telegram bot token, also inside api.telegram.org/bot<token>/.
  /\d{5,16}:A[\w-]{34,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  // Password in a URL; the e-mail rule finds it only before a host name with a top-level domain.
  /(?<=:\/\/[^\s/:@]*:)[^\s/]+(?=@)/g,
  /\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  new RegExp(SECRET_NAME + String.raw`\\?["']?\s*[:=]+>?(?![:=>])` + GAP + SECRET_VALUE, 'gi'),
  new RegExp(String.raw`--[\w-]{0,40}?` + SECRET_NAME + String.raw`\s+(?!-)` + SECRET_VALUE, 'gi'),
];

const redactSensitive = value =>
  SENSITIVE_PATTERNS.reduce((text, pattern) => text.replace(pattern, '[REDACTED]'), value);

const INCIDENT_MARKERS = new Set([
  'incident',
  'incendent',
  'инцидент',
  'инцендент',
  'инциндент',
  // Common misspellings seen in owner chats.
  'incedent',
  'insident',
  'инцедент',
  'инсидент',
]);

// Links pasted before the marker: "https://hh.ru/vacancy/1 - инцидент - ...".
const LEADING_LINKS = /^(?:[^\p{L}\p{N}]*(?:https?:\/\/|www\.)\S+)+/u;

/**
 * The marker must open a line ("инцидент", "инцидент: ..."), so a message that
 * merely mentions an incident ("the incident is already recorded") is not one.
 * Links at the start of the line do not count as words.
 */
const isIncidentMessage = value =>
  typeof value === 'string' &&
  value.toLocaleLowerCase().split(/\r?\n/)
    .some(line => INCIDENT_MARKERS.has(
      (line.replace(LEADING_LINKS, '').match(/^[^\p{L}\p{N}]*([\p{L}\p{N}_]+)/u) || [])[1]));

/**
 * The marker stands anywhere in the message. The host's incident archive records
 * such a message, but DNA Light starts only from isIncidentMessage.
 */
const mentionsIncident = value =>
  typeof value === 'string' &&
  (value.toLocaleLowerCase().match(/[\p{L}\p{N}_]+/gu) || []).some(word => INCIDENT_MARKERS.has(word));

const boundedText = (value, limit, fromEnd = false) => {
  if (typeof value !== 'string') return '';
  const text = redactSensitive(value).trim();
  return (fromEnd ? text.slice(-limit) : text.slice(0, limit)).trim();
};


const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INCIDENT_ID = /^[A-Za-z0-9._:-]{1,100}$/;

/** Validate the host-supplied targets and earlier incidents; throws on bad input. */
const normalizeContext = context => {
  if (!context || typeof context !== 'object' || !Array.isArray(context.targets) ||
      !Array.isArray(context.earlier) || context.targets.length < 1 || context.targets.length > 20 ||
      context.earlier.length > 10) throw new TypeError('Invalid L2 context');
  const targets = context.targets.map(target => {
    if (!target || typeof target.slug !== 'string' || !SLUG.test(target.slug) ||
        typeof target.description !== 'string') throw new TypeError('Invalid L2 target');
    return { slug: target.slug, description: boundedText(target.description, 300) };
  });
  const slugs = new Set(targets.map(target => target.slug));
  const earlier = context.earlier.map(item => {
    if (!item || typeof item.id !== 'string' || !INCIDENT_ID.test(item.id) ||
        typeof item.skill !== 'string' || !slugs.has(item.skill) ||
        typeof item.instruction !== 'string') throw new TypeError('Invalid earlier incident');
    return { id: item.id, skill: item.skill, instruction: boundedText(item.instruction, 600) };
  });
  return { targets, earlier };
};

/**
 * Validate a proposed L2 rule against the authorized skills and open incidents.
 * @returns {{ok:true,value:{skill:string,instruction:string,recurrenceOf:string}}|{ok:false,reason:string}}
 */
const parseInstruction = (value, context) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'instruction,recurrenceOf,skill' ||
      Object.values(value).some(field => typeof field !== 'string')) {
    return { ok: false, reason: 'invalid-output-shape' };
  }
  const instruction = value.instruction.replace(/\s+/g, ' ').trim();
  if (instruction.length > MAX_INSTRUCTION_CHARS) return { ok: false, reason: 'instruction-too-long' };
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(instruction)) {
    return { ok: false, reason: 'instruction-contains-control-characters' };
  }
  if (FORBIDDEN_INSTRUCTION_PATTERNS.some(pattern => pattern.test(instruction))) {
    return { ok: false, reason: 'instruction-violates-policy-boundary' };
  }
  if (!instruction) return { ok: false, reason: 'no-actionable-instruction' };

  const { targets, earlier } = normalizeContext(context);
  const skill = value.skill.trim();
  const recurrenceOf = value.recurrenceOf.trim();
  if (!skill) return { ok: false, reason: 'no-applicable-skill' };
  if (!targets.some(target => target.slug === skill)) return { ok: false, reason: 'skill-not-authorized' };
  if (recurrenceOf && !earlier.some(item => item.id === recurrenceOf && item.skill === skill)) {
    return { ok: false, reason: 'invalid-recurrence-reference' };
  }
  return { ok: true, value: { skill, instruction, recurrenceOf } };
};

module.exports = {
  isIncidentMessage,
  mentionsIncident,
  normalizeContext,
  parseInstruction,
  redactSensitive,
};
