'use strict';

const childProcess = require('node:child_process');

const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;

/**
 * Run a command-line agent to completion, without a shell, and collect stdout.
 * A timeout kills the whole process tree.
 * @param {{command:string, args:string[], cwd:string, env:object, timeoutMs:number, stdin?:string, spawn?:Function}} input
 * @returns {Promise<{status:'exit'|'timeout'|'start-failed', code:number|null, stdout:string}>}
 */
function runCli(input) {
  const spawn = input.spawn ?? childProcess.spawn;
  return new Promise(resolve => {
    let stdout = '';
    let timer = null;
    let settled = false;
    const done = (status, code = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, code, stdout });
    };
    let child;
    try {
      child = spawn(input.command, input.args, {
        cwd: input.cwd,
        env: input.env,
        windowsHide: true,
        stdio: [input.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch {
      done('start-failed');
      return;
    }
    timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && child.pid) {
          childProcess.spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else child.kill('SIGKILL');
      } catch { /* already gone */ }
      done('timeout');
    }, input.timeoutMs);
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', chunk => { if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk; });
    child.stderr?.on('data', () => {});
    child.on('error', () => done('start-failed'));
    child.on('close', code => done('exit', code));
    if (input.stdin !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(input.stdin);
    }
  });
}

module.exports = { runCli };
