'use strict';

// Review one stored remedy plan with the real Claude, outside the gateway. Changes nothing but its work folder.
// node scripts/review-once.js <actions.json> <plan id> <revision number, or "current"> <work dir> [extra readable dir...]
const fs = require('node:fs');
const path = require('node:path');
const { createReviewer } = require('../src/reviewer');

const [storeFile, id, which, workDir, ...dirs] = process.argv.slice(2);
if (!workDir) {
  console.error('usage: review-once.js <actions.json> <plan id> <revision|current> <work dir> [dir...]');
  process.exit(2);
}
const plan = JSON.parse(fs.readFileSync(storeFile, 'utf8')).plans.find(item => item.id === id);
const index = which === 'current' ? plan.revisions.length : Number(which) - 1;
const current = which === 'current' ? plan.current : plan.revisions[index].plan;
createReviewer({ dirs })({
  plan: { ...plan, revisions: plan.revisions.slice(0, index) }, current,
  workspace: path.resolve(path.dirname(storeFile), '..', '..'), workDir: path.resolve(workDir),
}).then(result => console.log(JSON.stringify(result, null, 2)));
