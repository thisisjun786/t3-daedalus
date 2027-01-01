import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkDesignMap } from './check.mjs';
import { writeFileAtomic } from './schema.mjs';

export const DEFAULT_IRREVERSIBLE_PREFIXES = Object.freeze([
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

const VERIFY_CARD_MARKER = '<!-- design-map-verify-card -->';
const MAX_DISPLAY_PATHS = 25;

function normalizePath(raw, { keepTrailingSlash = false } = {}) {
  let cleaned = String(raw ?? '')
    .trim()
    .replace(/\\/g, '/');
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2);
  }
  cleaned = cleaned.replace(/^\/+/, '');
  if (!keepTrailingSlash) {
    cleaned = cleaned.replace(/\/+$/, '');
  } else if (cleaned.endsWith('/')) {
    cleaned = `${cleaned.replace(/\/+$/, '')}/`;
  }
  return cleaned;
}

export function parseIrreversiblePrefixes(text) {
  if (text == null) return [];
  const rawEntries = Array.isArray(text) ? text : String(text).split(/[\r\n,]+/);
  const seen = new Set();
  const prefixes = [];
  for (const raw of rawEntries) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const normalized = normalizePath(trimmed, { keepTrailingSlash: true });
    if (!normalized || normalized === '/' || seen.has(normalized)) continue;
    seen.add(normalized);
    prefixes.push(normalized);
  }
  return prefixes;
}

export function findIrreversiblePaths(changedPaths, prefixes = DEFAULT_IRREVERSIBLE_PREFIXES) {
  const normalizedPrefixes =
    typeof prefixes === 'string'
      ? parseIrreversiblePrefixes(prefixes)
      : parseIrreversiblePrefixes(prefixes ?? DEFAULT_IRREVERSIBLE_PREFIXES);

  if (normalizedPrefixes.length === 0 || !Array.isArray(changedPaths)) {
    return [];
  }

  const matched = [];
  const seen = new Set();
  for (const rawPath of changedPaths) {
    const norm = normalizePath(rawPath, { keepTrailingSlash: false });
    if (!norm || seen.has(norm)) continue;
    const isHit = normalizedPrefixes.some((prefix) => {
      if (prefix.endsWith('/')) {
        return norm.startsWith(prefix) || `${norm}/` === prefix;
      }
      return norm === prefix;
    });
    if (isHit) {
      seen.add(norm);
      matched.push(norm);
    }
  }
  return matched;
}

export function evaluateRatchet({ count, max, label = 'warnings' }) {
  const numCount = Number(count);
  const numMax = Number(max);
  if (!Number.isFinite(numCount) || numCount < 0) {
    throw new Error(`Invalid ratchet count "${count}": expected a non-negative number`);
  }
  if (!Number.isFinite(numMax) || numMax < 0) {
    throw new Error(`Invalid ratchet max "${max}": expected a non-negative number`);
  }
  const ok = numCount <= numMax;
  const canTighten = numCount < numMax;
  let message;
  if (!ok) {
    message = `Ratchet failed: ${label} increased (${numCount} > max ${numMax}).`;
  } else if (canTighten) {
    message = `Ratchet passed: ${label} (${numCount} / ${numMax}). Tighten ceiling to ${numCount}.`;
  } else {
    message = `Ratchet passed: ${label} at ceiling (${numCount} / ${numMax}).`;
  }
  return {
    ok,
    count: numCount,
    max: numMax,
    canTighten,
    message,
  };
}

function escapeCell(text) {
  return String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

function formatDesignMapStatus(designMap) {
  if (!designMap || designMap.skipped) return 'Skipped';
  if (designMap.ok) {
    const parts = [];
    if (typeof designMap.mechanisms === 'number') parts.push(`${designMap.mechanisms} mechanisms`);
    if (typeof designMap.pillars === 'number') parts.push(`${designMap.pillars} pillars`);
    if (designMap.docChecked) parts.push('doc synced');
    return parts.length > 0 ? `PASS (${parts.join(', ')})` : 'PASS';
  }
  const issueCount = Array.isArray(designMap.issues) ? designMap.issues.length : 0;
  return issueCount > 0 ? `FAIL (${issueCount} issue${issueCount === 1 ? '' : 's'})` : 'FAIL';
}

export function renderVerifyCard({
  status,
  sha = '',
  designMap = null,
  irreversiblePaths = [],
  ratchet = null,
  workflowUrl = '',
}) {
  const normalizedStatus = String(status ?? 'pass').toLowerCase() === 'pass' ? 'PASS' : 'FAIL';
  const shortSha = sha ? String(sha).trim().slice(0, 12) : 'n/a';
  const shaCell = workflowUrl ? `[\`${shortSha}\`](${workflowUrl})` : `\`${shortSha}\``;
  const paths = Array.isArray(irreversiblePaths) ? irreversiblePaths : [];

  const rows = [
    ['Status', `**${normalizedStatus}**`],
    ['Commit', shaCell],
    ['Design Map', escapeCell(formatDesignMapStatus(designMap))],
    [
      'Irreversible Paths',
      paths.length > 0 ? `${paths.length} touched (advisory)` : '0 touched',
    ],
  ];

  if (ratchet) {
    const ratchetState = ratchet.ok
      ? ratchet.canTighten
        ? `PASS (${ratchet.count}/${ratchet.max}, can tighten)`
        : `PASS (${ratchet.count}/${ratchet.max})`
      : `FAIL (${ratchet.count}/${ratchet.max})`;
    rows.push(['Ratchet', escapeCell(ratchetState)]);
  }

  const lines = [
    VERIFY_CARD_MARKER,
    `### Verify Card — ${normalizedStatus}`,
    '',
    '| Check | Result |',
    '| --- | --- |',
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
  ];

  if (designMap && !designMap.skipped && designMap.ok === false) {
    lines.push('', '#### Design Map Check Failures');
    const issues = Array.isArray(designMap.issues) && designMap.issues.length > 0
      ? designMap.issues
      : [designMap.error || 'Design map validation failed'];
    for (const issue of issues.slice(0, MAX_DISPLAY_PATHS)) {
      lines.push(`- ${issue}`);
    }
    if (issues.length > MAX_DISPLAY_PATHS) {
      lines.push(`- ... and ${issues.length - MAX_DISPLAY_PATHS} more`);
    }
  }

  if (paths.length > 0) {
    lines.push(
      '',
      '> [!WARNING]',
      '> **Irreversible paths touched (non-blocking review advisory):**',
    );
    for (const p of paths.slice(0, MAX_DISPLAY_PATHS)) {
      lines.push(`> - \`${p}\``);
    }
    if (paths.length > MAX_DISPLAY_PATHS) {
      lines.push(`> - ... and ${paths.length - MAX_DISPLAY_PATHS} more`);
    }
  }

  if (ratchet) {
    lines.push('', '#### Ratchet', '', `- ${ratchet.message}`);
  }

  if (workflowUrl) {
    lines.push('', `[View workflow run](${workflowUrl})`);
  }

  return `${lines.join('\n')}\n`;
}

export function findScopeMisses({ failedLane, merges, classify }) {
  if (typeof failedLane !== 'string' || failedLane.trim().length === 0) {
    throw new Error('failedLane must be a non-empty string');
  }
  if (!Array.isArray(merges)) {
    throw new Error('merges must be an array');
  }
  if (typeof classify !== 'function') {
    throw new Error('classify must be a function');
  }

  const lane = failedLane.trim();
  const misses = [];
  for (const merge of merges) {
    const paths = Array.isArray(merge?.paths) ? merge.paths : [];
    const classification = classify(paths);
    if (classification && classification[lane] === false) {
      misses.push({
        sha: String(merge.sha ?? ''),
        pr: merge.pr ?? null,
        lane,
        paths: [...paths],
      });
    }
  }
  return misses;
}

export function renderScopeCanaryComment(miss, runUrl = '') {
  const sha = String(miss?.sha ?? '');
  const lane = String(miss?.lane ?? '');
  const shortSha = sha.slice(0, 12) || 'unknown';
  const paths = Array.isArray(miss?.paths) ? miss.paths : [];
  const marker = `<!-- design-map-scope-canary:${sha}:${lane} -->`;

  const lines = [
    marker,
    `### Scope Canary Alert — missed lane \`${lane}\``,
    '',
    `Commit \`${shortSha}\`${miss?.pr ? ` (PR #${miss.pr})` : ''} merged with lane \`${lane}\` skipped (\`${lane}=false\`), and the \`${lane}\` lane subsequently failed on the default branch.`,
  ];

  if (runUrl) {
    lines.push('', `Failed run: ${runUrl}`);
  }

  lines.push('', `#### Changed Paths (${paths.length})`);
  if (paths.length === 0) {
    lines.push('- *(no changed paths recorded)*');
  } else {
    for (const p of paths.slice(0, MAX_DISPLAY_PATHS)) {
      lines.push(`- \`${p}\``);
    }
    if (paths.length > MAX_DISPLAY_PATHS) {
      lines.push(`- ... and ${paths.length - MAX_DISPLAY_PATHS} more`);
    }
  }

  lines.push(
    '',
    '#### Next Action',
    `Update the path classifier rules for lane \`${lane}\` so changes to these paths run \`${lane}\` before merge.`,
  );

  return `${lines.join('\n')}\n`;
}

export function judgeAutoRevert({
  attempt,
  failedJobsAttempt1 = [],
  failedJobsAttempt2 = [],
  isRevertCommit = false,
  hasExistingRevert = false,
  hasPendingAncestor = false,
}) {
  if (isRevertCommit) {
    return { action: 'skip', reason: 'never revert a revert' };
  }
  if (hasExistingRevert) {
    return { action: 'skip', reason: 'revert already exists' };
  }
  if (hasPendingAncestor) {
    return { action: 'defer', reason: 'unfinished ancestor run in range' };
  }

  const numAttempt = Number(attempt);
  if (!Number.isInteger(numAttempt) || numAttempt < 1) {
    throw new Error(`Invalid attempt "${attempt}": expected a positive integer`);
  }

  if (numAttempt === 1) {
    return {
      action: 'rerun-failed',
      reason: 'first failure on hosted runner; rerun failed jobs once',
    };
  }

  const set1 = new Set(
    (Array.isArray(failedJobsAttempt1) ? failedJobsAttempt1 : [])
      .map((j) => String(j ?? '').trim())
      .filter(Boolean),
  );
  const repeated = new Set();
  for (const job of Array.isArray(failedJobsAttempt2) ? failedJobsAttempt2 : []) {
    const clean = String(job ?? '').trim();
    if (clean && set1.has(clean)) {
      repeated.add(clean);
    }
  }
  const repeatedJobs = [...repeated].sort();

  if (repeatedJobs.length > 0) {
    return {
      action: 'revert',
      repeatedJobs,
      reason: 'same failure reproduced on retry',
    };
  }

  return {
    action: 'clear',
    repeatedJobs: [],
    reason: 'failure did not reproduce on retry (flake)',
  };
}

const CODEX_REVIEW_STATE_RE = /<!--\s*codex-review-state:v1\s+([\s\S]*?)\s*-->/g;
const EMPTY_REVIEW_STATE = Object.freeze({
  found: false,
  codeReview: null,
  securityReview: null,
  commentUrl: null,
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getCommentTimestamp(comment) {
  const raw = comment?.updated_at ?? comment?.created_at ?? comment?.updatedAt ?? comment?.createdAt;
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseCodexReviewState(issueComments, botLogin = 'chatgpt-codex-connector[bot]') {
  if (!Array.isArray(issueComments) || issueComments.length === 0) {
    return { ...EMPTY_REVIEW_STATE };
  }
  const targetLogin = String(botLogin ?? '').trim().toLowerCase();
  if (!targetLogin) {
    return { ...EMPTY_REVIEW_STATE };
  }

  const candidates = [];
  for (let i = 0; i < issueComments.length; i++) {
    const comment = issueComments[i];
    const login = String(comment?.user?.login ?? comment?.author?.login ?? '')
      .trim()
      .toLowerCase();
    if (login !== targetLogin) continue;
    const body = typeof comment?.body === 'string' ? comment.body : '';
    const matches = [...body.matchAll(CODEX_REVIEW_STATE_RE)];
    if (matches.length === 0) continue;
    candidates.push({
      index: i,
      timestamp: getCommentTimestamp(comment),
      rawJson: matches[matches.length - 1][1],
      commentUrl: comment?.html_url ?? comment?.url ?? null,
    });
  }

  if (candidates.length === 0) {
    return { ...EMPTY_REVIEW_STATE };
  }

  const allHaveTimestamps = candidates.every((c) => c.timestamp !== null);
  candidates.sort((a, b) => {
    if (allHaveTimestamps && a.timestamp !== b.timestamp) {
      return a.timestamp - b.timestamp;
    }
    return a.index - b.index;
  });

  const latest = candidates[candidates.length - 1];
  try {
    const parsed = JSON.parse(latest.rawJson);
    if (!isPlainObject(parsed)) {
      return { ...EMPTY_REVIEW_STATE };
    }
    const rawCodeReview = parsed.code_review ?? parsed.codeReview ?? null;
    const rawSecurityReview = parsed.security_review ?? parsed.securityReview ?? null;
    return {
      found: true,
      codeReview: isPlainObject(rawCodeReview) ? rawCodeReview : null,
      securityReview: isPlainObject(rawSecurityReview) ? rawSecurityReview : null,
      commentUrl:
        typeof latest.commentUrl === 'string' && latest.commentUrl.length > 0
          ? latest.commentUrl
          : null,
    };
  } catch {
    return { ...EMPTY_REVIEW_STATE };
  }
}

export function evaluateReviewGate({
  headSha,
  labels = [],
  skipLabel = 'skip-review-gate',
  isDraft = false,
  headRef = '',
  authorLogin = '',
  isSameRepo = false,
  reviewState,
  unresolvedThreads = 0,
}) {
  const normalizedHeadSha = String(headSha ?? '').trim();
  const shortSha = normalizedHeadSha.slice(0, 7) || 'unknown';
  const normalizedSkipLabel =
    typeof skipLabel === 'string' && skipLabel.length > 0 ? skipLabel : 'skip-review-gate';

  if (isDraft) {
    return {
      state: 'pass',
      reason: 'Draft PR skipped; review gate enforces once ready for review.',
    };
  }

  const normalizedHeadRef = String(headRef ?? '').trim();
  const normalizedAuthor = String(authorLogin ?? '').trim();
  if (
    Boolean(isSameRepo) &&
    (normalizedAuthor === 'github-actions[bot]' || normalizedAuthor === 'github-actions') &&
    (normalizedHeadRef.startsWith('revert/') || normalizedHeadRef.startsWith('auto-revert/'))
  ) {
    return {
      state: 'pass',
      reason: `Bypassed for automated repair PR (${normalizedHeadRef}).`,
    };
  }

  const labelNames = Array.isArray(labels)
    ? labels
        .map((entry) => (typeof entry === 'string' ? entry : entry?.name))
        .filter((name) => typeof name === 'string')
    : [];

  if (labelNames.includes(normalizedSkipLabel)) {
    return {
      state: 'pass',
      reason: `Bypassed via "${normalizedSkipLabel}" label.`,
    };
  }

  if (!reviewState || !reviewState.found || !reviewState.codeReview) {
    return {
      state: 'pending',
      reason: `Waiting for automated review on ${shortSha}.`,
    };
  }

  const cr = reviewState.codeReview;
  if (!normalizedHeadSha || cr.commit_sha !== normalizedHeadSha) {
    return {
      state: 'pending',
      reason: `Waiting for automated review on ${shortSha} (last reviewed ${(cr.commit_sha || 'none').slice(0, 7)}).`,
    };
  }

  if (cr.status === 'failed') {
    return {
      state: 'fail',
      reason: `Automated review failed on ${shortSha}; re-request review or add "${normalizedSkipLabel}".`,
    };
  }

  if (cr.status !== 'completed') {
    return {
      state: 'pending',
      reason: `Automated review in progress on ${shortSha} (status: ${cr.status || 'unknown'}).`,
    };
  }

  const threadCount = Number(unresolvedThreads);
  const unresolved = Number.isFinite(threadCount) && threadCount > 0 ? threadCount : 0;
  if (unresolved > 0) {
    return {
      state: 'fail',
      reason: `${unresolved} unresolved review thread(s) remain.`,
    };
  }

  if (cr.has_unresolved_findings === true) {
    return {
      state: 'fail',
      reason: `Automated review reported unresolved findings on ${shortSha}.`,
    };
  }

  return {
    state: 'pass',
    reason: `Automated review completed on ${shortSha} with 0 unresolved threads.`,
  };
}

function parseBoolFlag(value, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  const lowered = String(value).trim().toLowerCase();
  if (['true', '1', 'yes'].includes(lowered)) return true;
  if (['false', '0', 'no'].includes(lowered)) return false;
  throw new Error(`Invalid boolean flag value "${value}": expected true or false`);
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function getGitChangedPaths(dir, base, head) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', base, head], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function getGitHeadSha(dir) {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function parseClassifierOutput(stdout) {
  const result = {};
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim().toLowerCase();
    if (!key) continue;
    if (val === 'true') result[key] = true;
    else if (val === 'false') result[key] = false;
  }
  return result;
}

function runVerifyCardCli(flags) {
  const dir = resolve(flags.dir ?? '.');
  const base = flags.base ?? 'HEAD^1';
  const head = flags.head ?? 'HEAD';
  const runDesignMapCheck = parseBoolFlag(flags['design-map-check'], true);
  const checkDoc = parseBoolFlag(flags['check-doc'], false);
  const docPath = flags['doc-path'] ?? 'docs/DESIGN-MAP.md';
  const workflowUrl = typeof flags['workflow-url'] === 'string' ? flags['workflow-url'] : '';
  const sha =
    typeof flags.sha === 'string' && flags.sha.trim().length > 0
      ? flags.sha.trim()
      : getGitHeadSha(dir);

  let designMap;
  if (runDesignMapCheck) {
    try {
      const summary = checkDesignMap(dir, { checkDoc, docPath });
      designMap = { ok: true, ...summary };
    } catch (err) {
      designMap = {
        ok: false,
        error: err.message,
        issues: Array.isArray(err.issues) ? err.issues : [err.message],
      };
    }
  } else {
    designMap = { skipped: true, ok: true };
  }

  const changedPaths = getGitChangedPaths(dir, base, head);
  const rawPrefixes = flags['irreversible-prefixes'];
  const prefixes =
    typeof rawPrefixes === 'string' && rawPrefixes.trim().length > 0
      ? parseIrreversiblePrefixes(rawPrefixes)
      : DEFAULT_IRREVERSIBLE_PREFIXES;
  const irreversiblePaths = findIrreversiblePaths(changedPaths, prefixes);

  const hasCount =
    flags['ratchet-count'] !== undefined && String(flags['ratchet-count']).trim() !== '';
  const hasMax =
    flags['ratchet-max'] !== undefined && String(flags['ratchet-max']).trim() !== '';
  let ratchet = null;
  if (hasCount || hasMax) {
    if (!hasCount || !hasMax) {
      throw new Error('Both --ratchet-count and --ratchet-max must be provided together');
    }
    ratchet = evaluateRatchet({
      count: flags['ratchet-count'],
      max: flags['ratchet-max'],
      label: typeof flags['ratchet-label'] === 'string' ? flags['ratchet-label'] : 'warnings',
    });
  }

  const ok = designMap.ok && (!ratchet || ratchet.ok);
  const status = ok ? 'pass' : 'fail';
  const markdown = renderVerifyCard({
    status,
    sha,
    designMap,
    irreversiblePaths,
    ratchet,
    workflowUrl,
  });

  if (typeof flags['out-md'] === 'string' && flags['out-md'].trim().length > 0) {
    writeFileAtomic(resolve(flags['out-md']), markdown);
  }

  const summaryParts = [
    `verify-card: ${status.toUpperCase()}`,
    `design-map=${designMap.skipped ? 'skipped' : designMap.ok ? 'ok' : 'fail'}`,
    `irreversible=${irreversiblePaths.length}`,
  ];
  if (ratchet) {
    summaryParts.push(`ratchet=${ratchet.count}/${ratchet.max}(${ratchet.ok ? 'ok' : 'fail'})`);
  }
  console.log(summaryParts.join(' · '));

  if (!ok) {
    process.exitCode = 1;
  }
}

function runScopeCanaryCli(flags) {
  const failedLane = typeof flags['failed-lane'] === 'string' ? flags['failed-lane'].trim() : '';
  const mergesJsonPath =
    typeof flags['merges-json'] === 'string' ? flags['merges-json'].trim() : '';
  const classifierCmd =
    typeof flags['classifier-cmd'] === 'string' ? flags['classifier-cmd'].trim() : '';
  const runUrl = typeof flags['run-url'] === 'string' ? flags['run-url'].trim() : '';

  if (!failedLane) throw new Error('Missing required option --failed-lane');
  if (!mergesJsonPath) throw new Error('Missing required option --merges-json');
  if (!classifierCmd) throw new Error('Missing required option --classifier-cmd');

  const merges = JSON.parse(readFileSync(resolve(mergesJsonPath), 'utf8'));
  const classify = (paths) => {
    const input = paths.length > 0 ? `${paths.join('\n')}\n` : '';
    const res = spawnSync(classifierCmd, {
      shell: true,
      input,
      encoding: 'utf8',
    });
    if (res.error) {
      throw new Error(`Classifier command failed to spawn: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      throw new Error(`Classifier command exited with ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    return parseClassifierOutput(res.stdout);
  };

  const misses = findScopeMisses({ failedLane, merges, classify });
  const enriched = misses.map((miss) => ({
    ...miss,
    comment: renderScopeCanaryComment(miss, runUrl),
  }));

  const payload = {
    failedLane,
    totalMerges: Array.isArray(merges) ? merges.length : 0,
    misses: enriched,
  };

  if (typeof flags['out-json'] === 'string' && flags['out-json'].trim().length > 0) {
    writeFileAtomic(resolve(flags['out-json']), `${JSON.stringify(payload, null, 2)}\n`);
  }

  const md =
    enriched.length > 0
      ? enriched.map((m) => m.comment.trimEnd()).join('\n\n---\n\n') + '\n'
      : `### Scope Canary — \`${failedLane}\`\n\nNo missed merges detected across ${payload.totalMerges} commit(s).\n`;

  if (typeof flags['out-md'] === 'string' && flags['out-md'].trim().length > 0) {
    writeFileAtomic(resolve(flags['out-md']), md);
  }

  console.log(JSON.stringify(payload, null, 2));
}

function runJudgeRevertCli(flags) {
  const inputPath = typeof flags.input === 'string' ? flags.input.trim() : '';
  const raw =
    inputPath && inputPath !== '-'
      ? readFileSync(resolve(inputPath), 'utf8')
      : readFileSync(0, 'utf8');
  const data = JSON.parse(raw);
  const decision = judgeAutoRevert(data);
  console.log(JSON.stringify(decision, null, 2));
}

// Exit codes for review-gate CLI:
//   0 = pass    (review completed cleanly, draft PR, or bypassed via skip label)
//   1 = fail    (review failed, unresolved review threads, unresolved findings, or CLI error)
//   2 = pending (review not yet posted/completed for headSha; polling loop should wait)
function runReviewGateCli(flags) {
  const inputPath = typeof flags.input === 'string' ? flags.input.trim() : '';
  const raw =
    inputPath && inputPath !== '-'
      ? readFileSync(resolve(inputPath), 'utf8')
      : readFileSync(0, 'utf8');
  const data = JSON.parse(raw);

  const botLogin =
    typeof data.botLogin === 'string' && data.botLogin.trim().length > 0
      ? data.botLogin.trim()
      : undefined;
  const skipLabel =
    typeof data.skipLabel === 'string' && data.skipLabel.trim().length > 0
      ? data.skipLabel.trim()
      : undefined;

  const reviewState = parseCodexReviewState(data.issueComments, botLogin);
  const decision = evaluateReviewGate({
    headSha: data.headSha,
    labels: data.labels,
    skipLabel,
    isDraft: Boolean(data.isDraft),
    headRef: data.headRef,
    authorLogin: data.authorLogin,
    isSameRepo: Boolean(data.isSameRepo),
    reviewState,
    unresolvedThreads: data.unresolvedThreads,
  });

  console.log(
    JSON.stringify(
      {
        state: decision.state,
        reason: decision.reason,
        reviewState,
      },
      null,
      2,
    ),
  );

  if (decision.state === 'pending') {
    process.exitCode = 2;
  } else if (decision.state === 'fail') {
    process.exitCode = 1;
  } else {
    process.exitCode = 0;
  }
}

function runCli(argv) {
  const { positional, flags } = parseCliArgs(argv);
  const cmd = positional[0];
  if (!cmd || flags.help || cmd === 'help') {
    console.log(
      [
        'Usage: node src/ci-kit.mjs <verify-card|scope-canary|judge-revert|review-gate> [options]',
        '',
        'Subcommands:',
        '  verify-card   Run design-map check, irreversible-path scan, ratchet check, and render verify card',
        '  scope-canary  Detect merges whose classifier skipped a lane that later failed on main',
        '  judge-revert  Evaluate the 2-attempt repeat-failure gate for auto-revert',
        '  review-gate   Evaluate automated review status and thread resolution (exit 0=pass, 1=fail, 2=pending)',
      ].join('\n'),
    );
    return;
  }

  switch (cmd) {
    case 'verify-card':
      runVerifyCardCli(flags);
      return;
    case 'scope-canary':
      runScopeCanaryCli(flags);
      return;
    case 'judge-revert':
      runJudgeRevertCli(flags);
      return;
    case 'review-gate':
      runReviewGateCli(flags);
      return;
    default:
      throw new Error(
        `Unknown ci-kit command "${cmd}". Expected verify-card, scope-canary, judge-revert, or review-gate.`,
      );
  }
}

const isDirectEntry =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
