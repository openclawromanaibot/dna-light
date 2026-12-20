'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('./cli');

/** The npm-installed OpenCode binary; overridable in the plugin config. */
const defaultOpenCodeCommand = (env = process.env) => {
  const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const exe = path.join(appData, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
  return fs.existsSync(exe) ? exe : 'opencode';
};

/** Final assistant text from `opencode run --format json` output (one JSON event per line). */
const finalText = stdout => {
  let text = '';
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      const event = JSON.parse(line);
      if (event?.type === 'text' && typeof event.part?.text === 'string') text = event.part.text;
    } catch { /* not an event line */ }
  }
  return text;
};

/**
 * Run one non-interactive OpenCode session.
 * The task goes in a file (no command-line length limit); the permission
 * policy goes in OPENCODE_CONFIG_CONTENT and applies to a private server.
 * @param {{task:string, config:object, cwd:string, workDir:string, title:string, timeoutMs:number,
 *   auto?:boolean, model?:string, command?:string, spawn?:Function, env?:object}} input
 * @returns {Promise<{ok:true,text:string}|{ok:false,reason:string}>}
 */
function runOpenCode(input) {
  const command = input.command || defaultOpenCodeCommand();
  fs.mkdirSync(input.workDir, { recursive: true });
  const taskFile = path.join(input.workDir, 'task.md');
  fs.writeFileSync(taskFile, input.task, { mode: 0o600 });
  const args = ['run', '--format', 'json', '--standalone', '--archived', '--title', input.title,
    ...(input.auto ? ['--auto'] : []), ...(input.model ? ['--model', input.model] : []),
    '--file', taskFile, 'Carry out the task in the attached file exactly. End with the JSON it asks for.'];

  return runCli({
    command, args, cwd: input.cwd, timeoutMs: input.timeoutMs, spawn: input.spawn,
    env: { ...(input.env ?? process.env), OPENCODE_CONFIG_CONTENT: JSON.stringify(input.config) },
  }).then(({ status, code, stdout }) => {
    try { fs.writeFileSync(path.join(input.workDir, 'output.jsonl'), stdout, { mode: 0o600 }); } catch { /* best effort */ }
    if (status !== 'exit') return { ok: false, reason: 'opencode-' + status };
    const text = finalText(stdout);
    if (text) return { ok: true, text };
    return { ok: false, reason: code !== 0 ? 'opencode-failed' : 'opencode-no-answer' };
  });
}

/** Last top-level JSON object in a model answer (it may wrap the JSON in prose or a code fence). */
const extractJson = text => {
  if (typeof text !== 'string') return null;
  const end = text.lastIndexOf('}');
  for (let start = text.lastIndexOf('{', end); start >= 0; start = text.lastIndexOf('{', start - 1)) {
    try {
      const value = JSON.parse(text.slice(start, end + 1));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* keep widening */ }
  }
  return null;
};

module.exports = { runOpenCode, extractJson, finalText, defaultOpenCodeCommand };
