import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(path.join(root, ...parts), 'utf8');
const ULTRA = ['fwu', 'fuu', 'fgu', 'fcu'];

test('ultra doors are locked to manual invocation in both manifests', () => {
  for (const name of ULTRA) {
    const frontmatter = read('skills/doors', name, 'SKILL.md').split('\n---\n')[0];
    assert.match(frontmatter, /^disable-model-invocation: true$/m, name);
    assert.match(read('skills/doors', name, 'agents/openai.yaml'), /^policy:\n  allow_implicit_invocation: false$/m, name);
  }
});

const skillText = (group, name) => {
  const dir = path.join(root, 'skills', group, name);
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(path.join(e.parentPath, e.name), 'utf8'))
    .join('\n');
};
const allSkills = ['doors', 'primitives'].flatMap((group) => readdirSync(path.join(root, 'skills', group)).map((name) => [group, name]));

test('no other skill mentions an ultra door, so none can start or suggest one', () => {
  for (const [group, name] of allSkills) {
    if (ULTRA.includes(name)) continue;
    assert.doesNotMatch(skillText(group, name), /\b(?:fwu|fuu|fgu|fcu)\b/, name);
  }
});

test('the Fable lane exists only in fcu, and no ultra door inflates effort', () => {
  for (const [group, name] of allSkills) {
    if (name !== 'fcu') assert.doesNotMatch(skillText(group, name), /claude-fable/i, name);
  }
  for (const name of ULTRA) {
    assert.doesNotMatch(skillText('doors', name), /\b(?:xhigh|ultracode: false)\b|["'`](?:max|ultra)["'`]/, name);
  }
  for (const name of ['fwu', 'fuu', 'fgu']) {
    const text = skillText('doors', name);
    assert.doesNotMatch(text, /ultracode:/i, name);
    assert.ok(text.includes('never raise effort or switch to a flagship tier because this door was invoked'), name);
  }
});

test('the fcu Fable lane and audit keep their settings, quota gate, and hard stops', () => {
  const fcu = skillText('doors', 'fcu');
  for (const clause of [
    '`claudeAgent/claude-fable-5-2` with `ultracode: true` and `effort: "high"`',
    'more than 5% remaining in the Fable weekly window (`seven_day_fable`)',
    'If the user asked for Fable and it does not qualify, stop',
    'Never switch on your own',
    'Never use it to write fixes, and never silently swap it',
    'do not declare the round clean or the audit done',
  ]) {
    assert.ok(fcu.includes(clause), clause);
  }
  assert.deepEqual([...new Set(fcu.match(/effort: "[a-z]+"/g))], ['effort: "high"']);
  assert.ok(read('rules/AGENTS.md').includes('Never use Fable for coding or implementation.'));
});

test('every ultra door isolates untrusted code or falls back to reading it', () => {
  for (const name of ULTRA) {
    const text = skillText('doors', name);
    assert.match(text, /Untrusted or contributor-controlled code/, name);
    assert.ok(text.includes('inside OS isolation (container, VM, or OS sandbox)'), name);
  }
});

test('documented skill counts match the shipped skills', () => {
  const count = (group) => readdirSync(path.join(root, 'skills', group), { withFileTypes: true }).filter((e) => e.isDirectory()).length;
  const primitives = count('primitives');
  const total = count('doors') + primitives;
  assert.ok(read('package.json').includes(`${total} cross-runtime skills`));
  assert.ok(read('AGENTS.md').includes(`(${total} skills total`));
  const readme = read('README.md');
  assert.ok(readme.includes(`**${total} Cross-Runtime Agent Skills**`));
  for (const [, n] of readme.matchAll(/all (\d+) skills/g)) assert.equal(Number(n), total);
  for (const [, n] of readme.matchAll(/(\d+) shared (?:primitives|skills)/gi)) assert.equal(Number(n), primitives);
});
