#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { check: checkSkills } = require('./skills.cjs');

const root = path.resolve(__dirname, '../..');
const allowUnshipped = process.argv.includes('--allow-unshipped');

async function main() {
  const problems = [];

  for (const req of ['LICENSE', 'NOTICE', 'README.md', 'AGENTS.md', 'install.sh', '.agents/invocation.md', 'rules/AGENTS.md']) {
    if (!fs.existsSync(path.join(root, req))) {
      problems.push(`${req}:0: missing required repository file`);
    }
  }

  const skillRes = await checkSkills(root, { allowUnshipped });
  problems.push(...skillRes.problems);

  if (problems.length > 0) {
    for (const p of problems) console.error('FAIL', p);
    process.exit(1);
  }

  console.log(`OK: checked ${skillRes.count} skills and repository contracts${allowUnshipped ? ' (stage-1 unshipped targets allowed)' : ''}.`);
}

main().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
