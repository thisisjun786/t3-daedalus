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

test('only fcu carries the Fable Ultracode lane, and no ultra door inflates effort', () => {
  const text = (name) => {
    const dir = path.join(root, 'skills/doors', name);
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => readFileSync(path.join(e.parentPath, e.name), 'utf8'))
      .join('\n');
  };
  for (const name of ULTRA) {
    assert.doesNotMatch(text(name), /["'`](?:xhigh|max|ultra)["'`]/, name);
  }
  for (const name of ['fwu', 'fuu', 'fgu']) {
    assert.doesNotMatch(text(name), /claude-fable|ultracode/i, name);
  }
  const fcu = text('fcu');
  for (const needle of ['claude-fable-5-2', 'ultracode: true', 'seven_day_fable', 'more than 5%']) {
    assert.ok(fcu.includes(needle), needle);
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
