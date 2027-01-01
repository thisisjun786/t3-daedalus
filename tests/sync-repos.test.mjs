import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SYNC_SCRIPT = fileURLToPath(new URL('../deploy/sync-repos.sh', import.meta.url));

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

describe('deploy/sync-repos.sh', () => {
  it('fast-forwards clean repos and skips dirty repos without losing edits', () => {
    const work = mkdtempSync(join(tmpdir(), 'design-map-sync-'));
    try {
      const originBare = join(work, 'origin.git');
      const author = join(work, 'author');
      const reposDir = join(work, 'repos');
      const cleanClone = join(reposDir, 'clean-repo');
      const dirtyClone = join(reposDir, 'dirty-repo');
      const lockFile = join(work, 'sync.lock');

      mkdirSync(reposDir, { recursive: true });
      git(work, 'init', '--bare', originBare);
      git(work, 'clone', originBare, author);
      git(author, 'checkout', '-B', 'main');
      writeFileSync(join(author, 'state.txt'), 'v1\n');
      git(author, 'add', 'state.txt');
      git(author, 'commit', '-m', 'init');
      git(author, 'push', '-u', 'origin', 'main');
      git(originBare, 'symbolic-ref', 'HEAD', 'refs/heads/main');

      git(work, 'clone', originBare, cleanClone);
      git(work, 'clone', originBare, dirtyClone);

      // Make dirtyClone dirty before upstream advances
      writeFileSync(join(dirtyClone, 'local.txt'), 'uncommitted\n');

      // Advance upstream to v2
      writeFileSync(join(author, 'state.txt'), 'v2\n');
      git(author, 'add', 'state.txt');
      git(author, 'commit', '-m', 'v2');
      git(author, 'push', 'origin', 'main');

      const out = execFileSync('bash', [SYNC_SCRIPT], {
        encoding: 'utf8',
        env: {
          ...process.env,
          REPOS_PATH: reposDir,
          DESIGN_MAP_SYNC_LOCK: lockFile,
        },
      });

      assert.match(out, /updated clean-repo/);
      assert.equal(readFileSync(join(cleanClone, 'state.txt'), 'utf8'), 'v2\n');
      // Dirty repo was preserved untouched
      assert.equal(readFileSync(join(dirtyClone, 'state.txt'), 'utf8'), 'v1\n');
      assert.equal(readFileSync(join(dirtyClone, 'local.txt'), 'utf8'), 'uncommitted\n');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('syncs a repo whose single-branch fetch refspec pointed at another branch', () => {
    const work = mkdtempSync(join(tmpdir(), 'design-map-sync-single-'));
    try {
      const originBare = join(work, 'origin.git');
      const author = join(work, 'author');
      const reposDir = join(work, 'repos');
      const singleClone = join(reposDir, 'single-repo');
      const lockFile = join(work, 'sync.lock');

      mkdirSync(reposDir, { recursive: true });
      git(work, 'init', '--bare', originBare);
      git(work, 'clone', originBare, author);
      git(author, 'checkout', '-B', 'main');
      writeFileSync(join(author, 'state.txt'), 'v1\n');
      git(author, 'add', 'state.txt');
      git(author, 'commit', '-m', 'init');
      git(author, 'push', '-u', 'origin', 'main');
      git(originBare, 'symbolic-ref', 'HEAD', 'refs/heads/main');

      git(work, 'clone', '--single-branch', '-b', 'main', originBare, singleClone);
      // Simulate stale single-branch refspec from an earlier feature branch clone
      git(singleClone, 'config', 'remote.origin.fetch', '+refs/heads/old-branch:refs/remotes/origin/old-branch');

      writeFileSync(join(author, 'state.txt'), 'v2\n');
      git(author, 'add', 'state.txt');
      git(author, 'commit', '-m', 'v2');
      git(author, 'push', 'origin', 'main');

      const out = execFileSync('bash', [SYNC_SCRIPT], {
        encoding: 'utf8',
        env: {
          ...process.env,
          REPOS_PATH: reposDir,
          DESIGN_MAP_SYNC_LOCK: lockFile,
        },
      });

      assert.match(out, /updated single-repo/);
      assert.equal(readFileSync(join(singleClone, 'state.txt'), 'utf8'), 'v2\n');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
