'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { redactSensitive } = require('./incident');

const PROCESS_SCRIPT = [
  "$os = Get-CimInstance Win32_OperatingSystem",
  "'boot: ' + $os.LastBootUpTime.ToString('o')",
  "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } |",
  "  Sort-Object CreationDate -Descending | Select-Object -First 60 |",
  "  ForEach-Object { 'pid ' + $_.ProcessId + ' started ' + $_.CreationDate.ToString('o') + ' ' + $_.CommandLine }",
].join('\n');

/** Newest gateway log file (the investigator reads it itself). */
const gatewayLogPath = (homeDir = os.homedir()) => {
  const dir = path.join(homeDir, '.openclaw', 'tmp', 'openclaw');
  try {
    const logs = fs.readdirSync(dir).filter(name => /^openclaw-\d{4}-\d{2}-\d{2}\.log$/.test(name)).sort();
    if (logs.length) return path.join(dir, logs[logs.length - 1]);
  } catch { /* no log directory */ }
  return dir;
};

/**
 * Host facts that are not readable as files: time, last boot and the live
 * processes with their start times and command lines. Read-only.
 * @returns {Promise<string>}
 */
const collectFacts = ({ execFile = childProcess.execFile, now = Date.now } = {}) => new Promise(resolve => {
  const header = 'now: ' + new Date(now()).toISOString();
  if (process.platform !== 'win32') {
    resolve(header + '\nboot: ' + new Date(now() - os.uptime() * 1000).toISOString());
    return;
  }
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROCESS_SCRIPT],
    { timeout: 30_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      const lines = String(stdout || '').split(/\r?\n/).filter(Boolean).map(line => redactSensitive(line).slice(0, 300));
      resolve([header, ...lines, ...(error ? ['(process list incomplete: ' + (error.code ?? 'error') + ')'] : [])]
        .join('\n'));
    });
});

module.exports = { collectFacts, gatewayLogPath };
