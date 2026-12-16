'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REVIEW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Remedies that still change the system (or are about to): checked daily, backups kept. */
const LIVE = ['active', 'pending', 'lost'];

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
};

const registryFile = storeDir => path.join(storeDir, 'guardrails.json');

/** guardrails.json: every applied remedy, what it protects, how to undo it, when to review it. */
const readRegistry = storeDir => {
  let value;
  try { value = JSON.parse(fs.readFileSync(registryFile(storeDir), 'utf8')); } catch { value = null; }
  if (!value || !Array.isArray(value.items)) value = { version: 1, items: [] };
  // Entries written before statuses existed.
  for (const item of value.items) item.status ??= item.fixedLive ? 'active' : 'pending';
  return value;
};

const writeRegistry = (storeDir, value) => writeJson(registryFile(storeDir), value);

/** Apply a change to one entry; returns the updated entry or null. */
const updateItem = (storeDir, id, patch) => {
  const value = readRegistry(storeDir);
  const item = value.items.find(entry => entry.id === id);
  if (!item) return null;
  Object.assign(item, typeof patch === 'function' ? patch(item) : patch);
  writeRegistry(storeDir, value);
  return item;
};

const reviewDate = now => new Date(now + REVIEW_DAYS * DAY_MS).toISOString().slice(0, 10);

module.exports = { readRegistry, writeRegistry, updateItem, writeJson, reviewDate, LIVE, REVIEW_DAYS, DAY_MS };
