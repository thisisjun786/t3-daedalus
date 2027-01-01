import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_IRREVERSIBLE_PREFIXES,
  evaluateRatchet,
  evaluateReviewGate,
  findIrreversiblePaths,
  findScopeMisses,
  judgeAutoRevert,
  parseCodexReviewState,
  parseIrreversiblePrefixes,
  renderScopeCanaryComment,
  renderVerifyCard,
} from '../src/ci-kit.mjs';
import { initDesignMap } from '../src/init.mjs';

const CI_KIT_PATH = fileURLToPath(new URL('../src/ci-kit.mjs', import.meta.url));

function makeTempDir(prefix = 'design-map-ci-kit-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(root) {
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test Bot'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test-bot@example.invalid'], { cwd: root });
}

describe('ci-kit irreversible paths', () => {
  it('exposes frozen DEFAULT_IRREVERSIBLE_PREFIXES with expected boundaries', () => {
    assert.ok(Object.isFrozen(DEFAULT_IRREVERSIBLE_PREFIXES));
    assert.deepEqual(DEFAULT_IRREVERSIBLE_PREFIXES, [
      '.github/workflows/',
      '.design-map/POLICY.md',
      'deny.toml',
      'migrations/',
      'contracts/',
      'crates/contract/',
      'crates/permission/',
      'crates/outlets/',
      'docs/decisions/',
    ]);
  });

  it('parses newline/comma lists, ignores comments, strips ./, keeps trailing slash, and deduplicates', () => {
    const parsed = parseIrreversiblePrefixes(`
      # Database schema
      ./migrations/
      ././contracts/openapi.yaml, Dockerfile
      migrations/
      compose.yaml
      docs\\decisions\\
    `);
    assert.deepEqual(parsed, [
      'migrations/',
      'contracts/openapi.yaml',
      'Dockerfile',
      'compose.yaml',
      'docs/decisions/',
    ]);
    assert.deepEqual(parseIrreversiblePrefixes(''), []);
    assert.deepEqual(parseIrreversiblePrefixes(null), []);
  });

  it('matches directory prefixes and exact paths without false prefix collisions, normalizing and deduplicating', () => {
    const changed = [
      './migrations/001_init.sql',
      'migrations/001_init.sql',
      'migrations-archive/old.sql',
      './Dockerfile',
      'Dockerfile.dev',
      'src/app.mjs',
      'docs/decisions/0001-core.md',
      'contracts',
    ];
    const prefixes = ['migrations/', 'Dockerfile', 'docs/decisions/', 'contracts/'];
    const hits = findIrreversiblePaths(changed, prefixes);
    assert.deepEqual(hits, [
      'migrations/001_init.sql',
      'Dockerfile',
      'docs/decisions/0001-core.md',
      'contracts',
    ]);

    // Default prefixes match CI/policy tamper boundaries and crates/permission/ without passing prefixes explicitly
    const defaultHits = findIrreversiblePaths([
      './crates/permission/src/lib.rs',
      '.github/workflows/ci.yml',
      '.github/ISSUE_TEMPLATE/bug.md',
      '.design-map/POLICY.md',
      '.design-map/map.json',
      'deny.toml',
      'deny.toml.example',
      'README.md',
    ]);
    assert.deepEqual(defaultHits, [
      'crates/permission/src/lib.rs',
      '.github/workflows/ci.yml',
      '.design-map/POLICY.md',
      'deny.toml',
    ]);
  });
});

describe('ci-kit ratchet', () => {
  it('passes and suggests tightening when count < max', () => {
    const res = evaluateRatchet({ count: 3, max: 5, label: 'clippy warnings' });
    assert.equal(res.ok, true);
    assert.equal(res.count, 3);
    assert.equal(res.max, 5);
    assert.equal(res.canTighten, true);
    assert.match(res.message, /clippy warnings/);
    assert.match(res.message, /Tighten ceiling to 3/i);
  });

  it('passes at ceiling without tighten suggestion when count === max', () => {
    const res = evaluateRatchet({ count: 5, max: 5 });
    assert.equal(res.ok, true);
    assert.equal(res.canTighten, false);
    assert.match(res.message, /at ceiling/i);
  });

  it('fails when count > max and rejects negative or non-numeric inputs', () => {
    const res = evaluateRatchet({ count: 6, max: 5, label: 'lint errors' });
    assert.equal(res.ok, false);
    assert.equal(res.canTighten, false);
    assert.match(res.message, /failed/i);
    assert.match(res.message, /6 > max 5/);

    assert.throws(() => evaluateRatchet({ count: -1, max: 5 }), /Invalid ratchet count/);
    assert.throws(() => evaluateRatchet({ count: 1, max: 'NaN' }), /Invalid ratchet max/);
  });
});

describe('ci-kit renderVerifyCard', () => {
  it('renders sticky marker, status table, WARNING advisory for irreversible paths, and ratchet details', () => {
    const ratchet = evaluateRatchet({ count: 2, max: 4, label: 'warnings' });
    const md = renderVerifyCard({
      status: 'pass',
      sha: 'abcdef1234567890',
      designMap: { ok: true, mechanisms: 4, pillars: 2, docChecked: true },
      irreversiblePaths: ['migrations/001.sql', 'docs/decisions/0001.md'],
      ratchet,
      workflowUrl: 'https://github.com/org/repo/actions/runs/999',
    });

    assert.ok(md.startsWith('<!-- design-map-verify-card -->\n'));
    assert.match(md, /\| Status \| \*\*PASS\*\* \|/);
    assert.match(md, /`abcdef123456`/);
    assert.match(md, /4 mechanisms, 2 pillars, doc synced/);
    assert.match(md, /> \[!WARNING\]/);
    assert.match(md, /`migrations\/001\.sql`/);
    assert.match(md, /`docs\/decisions\/0001\.md`/);
    assert.match(md, /Tighten ceiling to 2/);
    assert.match(md, /https:\/\/github\.com\/org\/repo\/actions\/runs\/999/);
  });

  it('omits WARNING block when irreversiblePaths is empty and lists failures when designMap fails', () => {
    const md = renderVerifyCard({
      status: 'fail',
      sha: '111122223333',
      designMap: { ok: false, issues: ['item(a/b): missing proof'] },
      irreversiblePaths: [],
      ratchet: null,
    });

    assert.ok(md.includes('<!-- design-map-verify-card -->'));
    assert.match(md, /\| Status \| \*\*FAIL\*\* \|/);
    assert.doesNotMatch(md, /\[!WARNING\]/);
    assert.match(md, /item\(a\/b\): missing proof/);
  });
});

describe('ci-kit scope canary', () => {
  it('returns only merges where classify(paths)[failedLane] === false', () => {
    const merges = [
      { sha: 'aaa111', pr: 10, paths: ['docs/readme.md'] },
      { sha: 'bbb222', pr: 11, paths: ['src/core.mjs'] },
      { sha: 'ccc333', pr: 12, paths: ['scripts/helper.sh'] },
    ];
    const classify = (paths) => {
      if (paths.includes('src/core.mjs')) return { core: true, docs: false };
      if (paths.includes('docs/readme.md')) return { core: false, docs: true };
      return { docs: true }; // core is undefined -> not === false
    };

    const misses = findScopeMisses({ failedLane: 'core', merges, classify });
    assert.deepEqual(misses, [
      { sha: 'aaa111', pr: 10, lane: 'core', paths: ['docs/readme.md'] },
    ]);
  });

  it('renders idempotent marker, caps paths at 25, and includes run URL and next action', () => {
    const manyPaths = Array.from({ length: 30 }, (_, i) => `pkg/file-${i + 1}.mjs`);
    const md = renderScopeCanaryComment(
      { sha: 'deadbeef12345678', pr: 77, lane: 'rust-core', paths: manyPaths },
      'https://github.com/org/repo/actions/runs/555',
    );

    assert.ok(md.startsWith('<!-- design-map-scope-canary:deadbeef12345678:rust-core -->\n'));
    assert.match(md, /PR #77/);
    assert.match(md, /`pkg\/file-1\.mjs`/);
    assert.match(md, /`pkg\/file-25\.mjs`/);
    assert.doesNotMatch(md, /`pkg\/file-26\.mjs`/);
    assert.match(md, /\.\.\. and 5 more/);
    assert.match(md, /https:\/\/github\.com\/org\/repo\/actions\/runs\/555/);
    assert.match(md, /Update the path classifier rules for lane `rust-core`/);
  });
});

describe('ci-kit judgeAutoRevert', () => {
  it('enforces exact precedence: revert commit > existing revert > pending ancestor > attempt 1 > repeat intersection', () => {
    assert.deepEqual(
      judgeAutoRevert({
        attempt: 2,
        failedJobsAttempt1: ['test'],
        failedJobsAttempt2: ['test'],
        isRevertCommit: true,
        hasExistingRevert: true,
        hasPendingAncestor: true,
      }),
      { action: 'skip', reason: 'never revert a revert' },
    );

    assert.deepEqual(
      judgeAutoRevert({
        attempt: 2,
        failedJobsAttempt1: ['test'],
        failedJobsAttempt2: ['test'],
        isRevertCommit: false,
        hasExistingRevert: true,
        hasPendingAncestor: true,
      }),
      { action: 'skip', reason: 'revert already exists' },
    );

    assert.deepEqual(
      judgeAutoRevert({
        attempt: 2,
        failedJobsAttempt1: ['test'],
        failedJobsAttempt2: ['test'],
        isRevertCommit: false,
        hasExistingRevert: false,
        hasPendingAncestor: true,
      }),
      { action: 'defer', reason: 'unfinished ancestor run in range' },
    );

    assert.deepEqual(
      judgeAutoRevert({
        attempt: 1,
        failedJobsAttempt1: ['test'],
        failedJobsAttempt2: [],
        isRevertCommit: false,
        hasExistingRevert: false,
        hasPendingAncestor: false,
      }),
      {
        action: 'rerun-failed',
        reason: 'first failure on hosted runner; rerun failed jobs once',
      },
    );

    assert.deepEqual(
      judgeAutoRevert({
        attempt: 2,
        failedJobsAttempt1: ['lint', 'unit-test', 'build'],
        failedJobsAttempt2: ['unit-test', 'e2e', 'build', 'unit-test'],
      }),
      {
        action: 'revert',
        repeatedJobs: ['build', 'unit-test'],
        reason: 'same failure reproduced on retry',
      },
    );

    assert.deepEqual(
      judgeAutoRevert({
        attempt: 2,
        failedJobsAttempt1: ['unit-test'],
        failedJobsAttempt2: ['e2e'],
      }),
      {
        action: 'clear',
        repeatedJobs: [],
        reason: 'failure did not reproduce on retry (flake)',
      },
    );
  });
});

describe('ci-kit CLI subcommands', () => {
  it('verify-card runs design-map check, git diff irreversible scan, ratchet, and writes --out-md', () => {
    const root = makeTempDir();
    try {
      initGitRepo(root);
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src/index.mjs'), 'export const v = 1;\n', 'utf8');
      initDesignMap(root, { name: 'Verify Demo', repo: 'org/verify-demo' });
      execFileSync('git', ['add', '.'], { cwd: root });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root });

      mkdirSync(join(root, 'migrations'), { recursive: true });
      writeFileSync(join(root, 'migrations/001.sql'), 'CREATE TABLE t (id INT);\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: root });
      execFileSync('git', ['commit', '-q', '-m', 'add migration'], { cwd: root });

      const outMd = join(root, 'verify-card.md');
      const stdout = execFileSync(
        process.execPath,
        [
          CI_KIT_PATH,
          'verify-card',
          '--dir',
          root,
          '--base',
          'HEAD^1',
          '--head',
          'HEAD',
          '--design-map-check',
          'true',
          '--check-doc',
          'false',
          '--ratchet-count',
          '2',
          '--ratchet-max',
          '5',
          '--out-md',
          outMd,
        ],
        { encoding: 'utf8' },
      );

      assert.match(stdout, /verify-card: PASS/);
      assert.match(stdout, /irreversible=1/);
      const card = readFileSync(outMd, 'utf8');
      assert.ok(card.includes('<!-- design-map-verify-card -->'));
      assert.match(card, /\[!WARNING\]/);
      assert.match(card, /migrations\/001\.sql/);
      assert.match(card, /Tighten ceiling to 2/);

      // Ratchet failure exits 1 AND still writes the card
      const failMd = join(root, 'verify-card-fail.md');
      const failRun = spawnSync(
        process.execPath,
        [
          CI_KIT_PATH,
          'verify-card',
          '--dir',
          root,
          '--design-map-check',
          'false',
          '--ratchet-count',
          '9',
          '--ratchet-max',
          '5',
          '--out-md',
          failMd,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(failRun.status, 1);
      assert.match(failRun.stdout, /verify-card: FAIL/);
      assert.ok(existsSync(failMd));
      assert.match(readFileSync(failMd, 'utf8'), /\| Status \| \*\*FAIL\*\* \|/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('verify-card exits 1 and writes failure details when design-map check fails', () => {
    const root = makeTempDir();
    try {
      const outMd = join(root, 'dm-fail.md');
      const run = spawnSync(
        process.execPath,
        [CI_KIT_PATH, 'verify-card', '--dir', root, '--design-map-check', 'true', '--out-md', outMd],
        { encoding: 'utf8' },
      );
      assert.equal(run.status, 1);
      const card = readFileSync(outMd, 'utf8');
      assert.match(card, /\| Status \| \*\*FAIL\*\* \|/);
      assert.match(card, /No \.design-map\/ directory found/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('scope-canary executes classifier-cmd on stdin and writes JSON and Markdown outputs', () => {
    const root = makeTempDir();
    try {
      const mergesPath = join(root, 'merges.json');
      const classifierScript = join(root, 'classify.mjs');
      const outJson = join(root, 'out.json');
      const outMd = join(root, 'out.md');

      writeFileSync(
        mergesPath,
        JSON.stringify([
          { sha: '1111aaaa', pr: 42, paths: ['scripts/deploy.sh'] },
          { sha: '2222bbbb', pr: 43, paths: ['crates/core/src/lib.rs'] },
        ]),
        'utf8',
      );
      writeFileSync(
        classifierScript,
        `import { readFileSync } from 'node:fs';
const paths = readFileSync(0, 'utf8').split(/\\r?\\n/).filter(Boolean);
const hasCore = paths.some((p) => p.startsWith('crates/'));
console.log('core=' + (hasCore ? 'true' : 'false'));
console.log('docs=false');
`,
        'utf8',
      );

      execFileSync(
        process.execPath,
        [
          CI_KIT_PATH,
          'scope-canary',
          '--failed-lane',
          'core',
          '--merges-json',
          mergesPath,
          '--classifier-cmd',
          `"${process.execPath}" "${classifierScript}"`,
          '--run-url',
          'https://github.com/org/repo/actions/runs/123',
          '--out-json',
          outJson,
          '--out-md',
          outMd,
        ],
        { encoding: 'utf8' },
      );

      const parsed = JSON.parse(readFileSync(outJson, 'utf8'));
      assert.equal(parsed.failedLane, 'core');
      assert.equal(parsed.totalMerges, 2);
      assert.equal(parsed.misses.length, 1);
      assert.equal(parsed.misses[0].sha, '1111aaaa');
      assert.equal(parsed.misses[0].pr, 42);

      const md = readFileSync(outMd, 'utf8');
      assert.match(md, /<!-- design-map-scope-canary:1111aaaa:core -->/);
      assert.match(md, /scripts\/deploy\.sh/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('judge-revert reads JSON from --input file or stdin and prints decision JSON', () => {
    const root = makeTempDir();
    try {
      const inputPath = join(root, 'judge.json');
      writeFileSync(
        inputPath,
        JSON.stringify({
          attempt: 2,
          failedJobsAttempt1: ['test-node-24', 'lint'],
          failedJobsAttempt2: ['test-node-24'],
          isRevertCommit: false,
          hasExistingRevert: false,
          hasPendingAncestor: false,
        }),
        'utf8',
      );

      const fileOut = execFileSync(
        process.execPath,
        [CI_KIT_PATH, 'judge-revert', '--input', inputPath],
        { encoding: 'utf8' },
      );
      assert.deepEqual(JSON.parse(fileOut), {
        action: 'revert',
        repeatedJobs: ['test-node-24'],
        reason: 'same failure reproduced on retry',
      });

      const stdinRun = spawnSync(process.execPath, [CI_KIT_PATH, 'judge-revert'], {
        input: JSON.stringify({ attempt: 1, failedJobsAttempt1: ['test'] }),
        encoding: 'utf8',
      });
      assert.equal(stdinRun.status, 0);
      assert.deepEqual(JSON.parse(stdinRun.stdout), {
        action: 'rerun-failed',
        reason: 'first failure on hosted runner; rerun failed jobs once',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('review-gate CLI returns exit 0 on pass, 1 on fail, and 2 on pending via --input and stdin', () => {
    const root = makeTempDir();
    try {
      const headSha = 'abcdef1234567890abcdef1234567890abcdef12';
      const passInput = join(root, 'review-pass.json');
      writeFileSync(
        passInput,
        JSON.stringify({
          headSha,
          labels: [],
          isDraft: false,
          unresolvedThreads: 0,
          issueComments: [
            {
              user: { login: 'chatgpt-codex-connector[bot]' },
              html_url: 'https://github.com/org/repo/pull/1#issuecomment-100',
              body: `Review summary\n<!-- codex-review-state:v1 ${JSON.stringify({
                code_review: {
                  commit_sha: headSha,
                  status: 'completed',
                  has_any_findings: true,
                  has_unresolved_findings: false,
                },
              })} -->`,
            },
          ],
        }),
        'utf8',
      );

      const passRun = spawnSync(
        process.execPath,
        [CI_KIT_PATH, 'review-gate', '--input', passInput],
        { encoding: 'utf8' },
      );
      assert.equal(passRun.status, 0);
      const passJson = JSON.parse(passRun.stdout);
      assert.equal(passJson.state, 'pass');
      assert.match(passJson.reason, /abcdef1/);
      assert.equal(passJson.reviewState.found, true);
      assert.equal(
        passJson.reviewState.commentUrl,
        'https://github.com/org/repo/pull/1#issuecomment-100',
      );

      const pendingRun = spawnSync(process.execPath, [CI_KIT_PATH, 'review-gate'], {
        input: JSON.stringify({
          headSha,
          labels: [],
          isDraft: false,
          unresolvedThreads: 0,
          issueComments: [],
        }),
        encoding: 'utf8',
      });
      assert.equal(pendingRun.status, 2);
      const pendingJson = JSON.parse(pendingRun.stdout);
      assert.equal(pendingJson.state, 'pending');
      assert.equal(pendingJson.reviewState.found, false);

      const failRun = spawnSync(process.execPath, [CI_KIT_PATH, 'review-gate'], {
        input: JSON.stringify({
          headSha,
          labels: [],
          isDraft: false,
          unresolvedThreads: 2,
          issueComments: [
            {
              user: { login: 'chatgpt-codex-connector[bot]' },
              body: `<!-- codex-review-state:v1 ${JSON.stringify({
                code_review: {
                  commit_sha: headSha,
                  status: 'completed',
                  has_any_findings: true,
                  has_unresolved_findings: false,
                },
              })} -->`,
            },
          ],
        }),
        encoding: 'utf8',
      });
      assert.equal(failRun.status, 1);
      const failJson = JSON.parse(failRun.stdout);
      assert.equal(failJson.state, 'fail');
      assert.match(failJson.reason, /2 unresolved review thread\(s\)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ci-kit review gate parser and evaluator', () => {
  const HEAD_SHA = '1234567890abcdef1234567890abcdef12345678';
  const OLD_SHA = '9999999000000000111111112222222233333333';

  it('parseCodexReviewState picks the latest bot state comment and ignores spoofed non-bot comments', () => {
    const comments = [
      {
        user: { login: 'chatgpt-codex-connector[bot]' },
        html_url: 'https://github.com/org/repo/pull/5#issuecomment-1',
        created_at: '2026-01-01T00:00:00Z',
        body: `<!-- codex-review-state:v1 ${JSON.stringify({
          code_review: { commit_sha: OLD_SHA, status: 'completed', has_unresolved_findings: true },
        })} -->`,
      },
      {
        user: { login: 'random-contributor' },
        html_url: 'https://github.com/org/repo/pull/5#issuecomment-2',
        created_at: '2026-01-01T00:05:00Z',
        body: `<!-- codex-review-state:v1 ${JSON.stringify({
          code_review: { commit_sha: HEAD_SHA, status: 'completed', has_unresolved_findings: false },
        })} -->`,
      },
      {
        user: { login: 'chatgpt-codex-connector[bot]' },
        html_url: 'https://github.com/org/repo/pull/5#issuecomment-3',
        created_at: '2026-01-01T00:02:00Z',
        body: `Updated status\n<!-- codex-review-state:v1 ${JSON.stringify({
          code_review: {
            commit_sha: HEAD_SHA,
            status: 'completed',
            has_any_findings: true,
            has_unresolved_findings: false,
          },
          security_review: { commit_sha: HEAD_SHA, status: 'completed' },
        })} -->`,
      },
    ];

    const parsed = parseCodexReviewState(comments);
    assert.deepEqual(parsed, {
      found: true,
      codeReview: {
        commit_sha: HEAD_SHA,
        status: 'completed',
        has_any_findings: true,
        has_unresolved_findings: false,
      },
      securityReview: { commit_sha: HEAD_SHA, status: 'completed' },
      commentUrl: 'https://github.com/org/repo/pull/5#issuecomment-3',
    });

    // Respects custom botLogin
    const spoofedOnly = parseCodexReviewState(comments, 'other-review-bot[bot]');
    assert.deepEqual(spoofedOnly, {
      found: false,
      codeReview: null,
      securityReview: null,
      commentUrl: null,
    });
  });

  it('parseCodexReviewState returns empty state on missing or malformed JSON without falling back to stale comments', () => {
    assert.deepEqual(parseCodexReviewState([]), {
      found: false,
      codeReview: null,
      securityReview: null,
      commentUrl: null,
    });
    assert.deepEqual(parseCodexReviewState(null), {
      found: false,
      codeReview: null,
      securityReview: null,
      commentUrl: null,
    });

    const malformedLatest = [
      {
        user: { login: 'chatgpt-codex-connector[bot]' },
        html_url: 'https://github.com/org/repo/pull/5#issuecomment-1',
        body: `<!-- codex-review-state:v1 ${JSON.stringify({
          code_review: { commit_sha: HEAD_SHA, status: 'completed', has_unresolved_findings: false },
        })} -->`,
      },
      {
        user: { login: 'chatgpt-codex-connector[bot]' },
        html_url: 'https://github.com/org/repo/pull/5#issuecomment-2',
        body: '<!-- codex-review-state:v1 {not-valid-json -->',
      },
    ];
    assert.deepEqual(parseCodexReviewState(malformedLatest), {
      found: false,
      codeReview: null,
      securityReview: null,
      commentUrl: null,
    });
  });

  it('evaluateReviewGate covers draft, skip label, missing, stale, in-progress, failed, unresolved threads, unresolved findings, and clean pass', () => {
    // 1. Draft PR skips gate even when review failed
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        isDraft: true,
        reviewState: { found: true, codeReview: { commit_sha: HEAD_SHA, status: 'failed' } },
        unresolvedThreads: 5,
      }),
      {
        state: 'pass',
        reason: 'Draft PR skipped; review gate enforces once ready for review.',
      },
    );

    // 2. Skip label bypasses gate (supports default and custom skipLabel)
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        labels: ['bug', 'skip-review-gate'],
        reviewState: { found: false, codeReview: null },
      }),
      {
        state: 'pass',
        reason: 'Bypassed via "skip-review-gate" label.',
      },
    );
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        labels: [{ name: 'emergency-bypass' }],
        skipLabel: 'emergency-bypass',
        reviewState: { found: false, codeReview: null },
      }),
      {
        state: 'pass',
        reason: 'Bypassed via "emergency-bypass" label.',
      },
    );

    // 3. Missing review state -> pending
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        reviewState: { found: false, codeReview: null },
      }),
      {
        state: 'pending',
        reason: 'Waiting for automated review on 1234567.',
      },
    );

    // 4. Stale commit_sha -> pending
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        reviewState: {
          found: true,
          codeReview: { commit_sha: OLD_SHA, status: 'completed', has_unresolved_findings: false },
        },
      }),
      {
        state: 'pending',
        reason: 'Waiting for automated review on 1234567 (last reviewed 9999999).',
      },
    );

    // 5. In-progress status -> pending
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        reviewState: {
          found: true,
          codeReview: { commit_sha: HEAD_SHA, status: 'in_progress' },
        },
      }),
      {
        state: 'pending',
        reason: 'Automated review in progress on 1234567 (status: in_progress).',
      },
    );

    // 6. Failed status -> fail
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        reviewState: {
          found: true,
          codeReview: { commit_sha: HEAD_SHA, status: 'failed' },
        },
      }),
      {
        state: 'fail',
        reason: 'Automated review failed on 1234567; re-request review or add "skip-review-gate".',
      },
    );

    // 7. Completed + unresolved threads -> fail
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        unresolvedThreads: 3,
        reviewState: {
          found: true,
          codeReview: {
            commit_sha: HEAD_SHA,
            status: 'completed',
            has_any_findings: true,
            has_unresolved_findings: false,
          },
        },
      }),
      {
        state: 'fail',
        reason: '3 unresolved review thread(s) remain.',
      },
    );

    // 8. Completed + has_unresolved_findings: true -> fail
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        unresolvedThreads: 0,
        reviewState: {
          found: true,
          codeReview: {
            commit_sha: HEAD_SHA,
            status: 'completed',
            has_any_findings: true,
            has_unresolved_findings: true,
          },
        },
      }),
      {
        state: 'fail',
        reason: 'Automated review reported unresolved findings on 1234567.',
      },
    );

    // 9. Completed + has_any_findings: true + has_unresolved_findings: false + 0 unresolved threads -> pass
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        unresolvedThreads: 0,
        reviewState: {
          found: true,
          codeReview: {
            commit_sha: HEAD_SHA,
            status: 'completed',
            has_any_findings: true,
            has_unresolved_findings: false,
          },
        },
      }),
      {
        state: 'pass',
        reason: 'Automated review completed on 1234567 with 0 unresolved threads.',
      },
    );

    // 10. Trusted same-repo bot revert PR -> pass immediately without blocking emergency recovery
    assert.deepEqual(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        headRef: 'revert/aaaa-bbbb',
        authorLogin: 'github-actions[bot]',
        isSameRepo: true,
        reviewState: { found: false, codeReview: null },
      }),
      {
        state: 'pass',
        reason: 'Bypassed for automated repair PR (revert/aaaa-bbbb).',
      },
    );

    // 11. Fork or human revert branch -> does NOT bypass review gate
    assert.equal(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        headRef: 'revert/aaaa-bbbb',
        authorLogin: 'github-actions[bot]',
        isSameRepo: false,
        reviewState: { found: false, codeReview: null },
      }).state,
      'pending',
    );
    assert.equal(
      evaluateReviewGate({
        headSha: HEAD_SHA,
        headRef: 'auto-revert/12345678',
        authorLogin: 'some-human',
        isSameRepo: true,
        reviewState: { found: false, codeReview: null },
      }).state,
      'pending',
    );
  });
});
