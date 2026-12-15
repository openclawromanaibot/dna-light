'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;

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
  const spawn = input.spawn ?? childProcess.spawn;
  const command = input.command || defaultOpenCodeCommand();
  fs.mkdirSync(input.workDir, { recursive: true });
  const taskFile = path.join(input.workDir, 'task.md');
  fs.writeFileSync(taskFile, input.task, { mode: 0o600 });
  const args = ['run', '--format', 'json', '--standalone', '--archived', '--title', input.title,
    ...(input.auto ? ['--auto'] : []), ...(input.model ? ['--model', input.model] : []),
    '--file', taskFile, 'Carry out the task in the attached file exactly. End with the JSON it asks for.'];

  return new Promise(resolve => {
    let stdout = '';
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { fs.writeFileSync(path.join(input.workDir, 'output.jsonl'), stdout, { mode: 0o600 }); } catch { /* best effort */ }
      resolve(value);
    };
    let child;
    try {
      child = spawn(command, args, {
        cwd: input.cwd,
        env: { ...(input.env ?? process.env), OPENCODE_CONFIG_CONTENT: JSON.stringify(input.config) },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      done({ ok: false, reason: 'opencode-start-failed' });
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && child.pid) {
          childProcess.spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else child.kill('SIGKILL');
      } catch { /* already gone */ }
      done({ ok: false, reason: 'opencode-timeout' });
    }, input.timeoutMs);
    child.stdout?.on('data', chunk => { if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk; });
    child.stderr?.on('data', () => {});
    child.on('error', () => done({ ok: false, reason: 'opencode-start-failed' }));
    child.on('close', code => {
      const text = finalText(stdout);
      if (code !== 0 && !text) done({ ok: false, reason: 'opencode-failed' });
      else if (!text) done({ ok: false, reason: 'opencode-no-answer' });
      else done({ ok: true, text });
    });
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
