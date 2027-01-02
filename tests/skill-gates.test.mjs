import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const { check } = createRequire(import.meta.url)('../scripts/gates/skills.cjs');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Assembled so this public file holds no literal private token.
const POISON = [
  ['thread link', `see t3-${'thread'}://v2/abc`, /private link, path/],
  ['home path', `read /${'Users'}/someone/notes.md`, /private link, path/],
  ['private path inside a code fence', `\`\`\`sh\ncat /${'home'}/someone/x\n\`\`\``, /private link, path/],
  ['real email', 'mail someone@corp.io', /private link, path/],
  ['real domain that starts like an example', 'mail someone@example.com.corp.io', /private link, path/],
  ['em dash', 'one \u2014 two', /em dash/],
  ['parent traversal', 'see `../other/SKILL.md`', /cross-folder relative link/],
  ['placeholder', '[TODO: finish]', /TODO/],
  ['broken link', '[gone](./gone.md)', /broken local link/],
];

/** Copy one real skill, add a nested reference, append text to one file, and return the gate's problems. */
async function problemsWith(t, file, text) {
  const dir = mkdtempSync(path.join(tmpdir(), 'skill-gates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skill = path.join(dir, 'skills/primitives/swarm');
  cpSync(path.join(root, 'skills/primitives/swarm'), skill, { recursive: true });
  mkdirSync(path.join(skill, 'references/nested'));
  writeFileSync(path.join(skill, 'references/nested/extra.md'), '# Extra\n');
  appendFileSync(path.join(skill, file), `\n${text}\n`);
  return (await check(dir, { allowUnshipped: true })).problems;
}

for (const file of ['SKILL.md', 'references/routing.md', 'references/nested/extra.md']) {
  test(`the gate refuses poisoned prose in ${file}`, async (t) => {
    for (const [name, text, expected] of POISON) {
      const problems = await problemsWith(t, file, text);
      assert.equal(problems.length, 1, `${name}: ${problems.join('\n')}`);
      assert.ok(problems[0].startsWith(`skills/primitives/swarm/${file}:`), problems[0]);
      assert.match(problems[0], expected, name);
    }
  });

  test(`the gate accepts reserved example domains and fenced traversal in ${file}`, async (t) => {
    const text = 'git config user.email audit@example.invalid, a@example.com, b@docs.example.org, c@example.net.\n\n```sh\ncd ../app\n```';
    assert.deepEqual(await problemsWith(t, file, text), []);
  });
}

test('every shipped skill passes, and references need no SKILL.md sections', async () => {
  const { problems, count } = await check(root);
  assert.deepEqual(problems, []);
  assert.ok(count > 0);
});
