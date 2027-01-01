import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initDesignMap } from '../src/init.mjs';
import { loadDesignMap } from '../src/schema.mjs';

const bin = fileURLToPath(new URL('../bin/design-map.mjs', import.meta.url));

function fixture(t, titles = []) {
  const root = mkdtempSync(join(tmpdir(), 'design-map-issue-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initDesignMap(root, { name: 'Demo', repo: 'org/demo' });
  const { map, dir } = loadDesignMap(root);
  const [item] = map.items;
  item.target_repo = 'org/target';
  map.engines[0].name = '핵심';
  map.milestones[0].version = '0.0.1';
  const save = () => writeFileSync(join(dir, 'map.json'), JSON.stringify(map));
  save();

  // Capture exactly what would leave the process, including the Markdown on stdin.
  writeFileSync(join(root, 'gh'), `#!/bin/sh
if [ "$1" = api ]; then
  printf '%s\\n' "$@" > query
  if [ "$TITLES" = fail ]; then echo "lookup failed" >&2; exit 1; fi
  printf '%s\\n' "$TITLES"
else
  printf '%s\\n' "$@" >> args
  cat > body
  echo https://github.com/org/target/issues/77
fi
`, { mode: 0o755 });
  const cli = (...args) => execFileSync(process.execPath, [bin, 'issue', 'open', item.id, ...args], {
    cwd: root, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, PATH: root + ':' + process.env.PATH, TITLES: titles.join('\n') },
  });
  const log = name => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8').trimEnd() : '';
  return { root, map, item, save, cli, log };
}

test('English titles use the engine ID and slug, with card and CLI overrides, offline', t => {
  const { cli, save, log, item } = fixture(t);
  const preview = cli('--dry-run');
  assert.match(preview, /^Title: feat\(core\): bootstrap-guard$/m);
  assert.match(preview, /Milestone: first-release .*auto/);
  assert.match(preview, /마일스톤.*0\.0\.1 · 첫 출시/);
  item.en_title = 'Check the core boundary';
  save();
  assert.match(cli('--dry-run'), /^Title: Check the core boundary$/m);
  assert.match(cli('--dry-run', '--title', 'Override'), /^Title: Override$/m);
  assert.throws(() => cli('--title', '잘못된 제목'), /English issue title/);
  delete item.milestone;
  save();
  assert.throws(() => cli('--milestone', 'Override'), /milestone: required/);
  assert.equal(log('query') + log('args'), '');
});

test('CLI defaults to English on legacy maps and honors an explicit Korean setting', t => {
  const { map, item, cli, save } = fixture(t);
  delete map.project.issue_language;
  delete map.policy.require_milestone;
  delete map.milestones;
  delete item.milestone;
  save();
  assert.match(cli('--dry-run'), /^Title: feat\(core\): bootstrap-guard$/m);
  map.project.issue_language = 'ko';
  item.en_title = 'The English title';
  save();
  assert.match(cli('--dry-run'), /^Title: \[핵심 · P0\] 핵심 경계/m);
});

for (const [name, titles, expected] of [
  ['version', ['첫 출시', '0.0.1'], '0.0.1'],
  ['label', ['첫 출시'], '첫 출시'],
  ['ID', ['first-release'], 'first-release'],
  ['no exact match', ['0.0.10'], undefined],
]) {
  test('issue creation matches the target repository by ' + name, t => {
    const { root, cli, log } = fixture(t, titles);
    const result = cli();
    if (expected) assert.ok(result.includes('GitHub milestone: ' + expected));
    else assert.match(result, /no matching open GitHub milestone/);
    assert.match(log('query'), /repos\/org\/target\/milestones\?state=open.*\n--paginate/);
    const args = log('args').split('\n');
    assert.deepEqual(args, ['issue', 'create', '--repo', 'org/target', '--title', 'feat(core): bootstrap-guard',
      '--body-file', '-', ...(expected ? ['--milestone', expected] : [])]);
    assert.match(log('body'), /마일스톤.*0\.0\.1 · 첫 출시/);
    assert.deepEqual(loadDesignMap(root).map.items[0].issues, [77]);
    assert.match(cli(), /Already linked/);
    assert.equal(log('args'), args.join('\n'));
  });
}

test('explicit GitHub mappings and flags take precedence without listing milestones', t => {
  const { map, save, cli, log } = fixture(t);
  map.milestones[0].github_milestone = 'Public release';
  save();
  assert.match(cli('--dry-run'), /^Milestone: Public release$/m);
  cli('--title', 'Deliver the core', '--milestone', 'Beta 2');
  assert.match(log('args'), /--title\nDeliver the core\n.*\n-\n--milestone\nBeta 2$/);
  assert.equal(log('query'), '');
  save();
  cli();
  assert.match(log('args'), /--milestone\nPublic release$/);
  assert.equal(log('query'), '');
});

test('standalone versions work, and a failed lookup never publishes an issue', t => {
  const { root, map, item, save, cli, log } = fixture(t, ['fail']);
  delete map.milestones;
  delete map.policy.require_milestone;
  item.milestone = '0.0.1';
  save();
  assert.throws(() => cli(), /lookup failed/);
  assert.equal(log('args'), '');
  assert.deepEqual(loadDesignMap(root).map.items[0].issues, []);
});
