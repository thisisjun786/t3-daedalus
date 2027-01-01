import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign as signBytes, verify as verifyBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkAllowedKeys, isPlainObject, probeGitRepo } from './check.mjs';
import { expandHome, resolveOutsideGit } from './private-path.mjs';
import {
  QA_CONFIG_PATH,
  assertValidContract,
  computeDue,
  gitText,
  qaScenarios,
  readContractAt,
  resolveRef,
} from './qa.mjs';
import { DesignMapError, readJsonFile, writeFileAtomic } from './schema.mjs';

// A receipt is the only part of a QA run that leaves the host. It carries IDs, states and declared engine names,
// never output, so nothing a runner printed can leak through it.

export const RECEIPT_VERSION = 1;
export const RECEIPT_MARKER = '<!-- daedalus-qa-receipt:v1 -->';
export const QA_STATES = ['PASS', 'FAIL', 'BLOCKED', 'GAP', 'CLOSED'];
const ALLOWED_STATES = new Set(['PASS', 'GAP']);

const RECEIPT_KEYS = new Set(['payload', 'signature']);
const PAYLOAD_KEYS = new Set(['v', 'repo', 'head_sha', 'lane', 'signer', 'ran_at', 'plan_digest', 'verdicts']);
const VERDICT_KEYS = new Set(['id', 'state', 'engines_observed']);
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[\w.-]+$/;
const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
const MAX_COMMENT_CHARS = 65_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 200;
// Anyone can comment on a public commit. A broken receipt blocks a pull request only when it came from these authors.
const TRUSTED_AUTHORS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

const list = (value) => (Array.isArray(value) ? value : []);
const PATH_PART_RE = /^[a-z0-9][a-z0-9-]*$/;
const isString = (value) => typeof value === 'string' && value.length > 0;
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function fail(message, code) {
  throw new DesignMapError(message, { code });
}

// ---------------------------------------------------------------------------
// Signed payload
// ---------------------------------------------------------------------------

const canonical = (value) => JSON.stringify(value, (_, x) =>
  (isPlainObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** The exact bytes that are signed. Key order is fixed here, never taken from the input. */
export function canonicalPayload(p) {
  return JSON.stringify({
    v: p.v, repo: p.repo, head_sha: p.head_sha, lane: p.lane, signer: p.signer, ran_at: p.ran_at, plan_digest: p.plan_digest,
    verdicts: p.verdicts.map(({ id, state, engines_observed: engines }) => ({ id, state, ...(engines && { engines_observed: engines }) })),
  });
}

/** Binds a receipt to the full definition of what ran: the project, the lane policy and every scenario in the plan. */
export function planDigest(contract, lane, scenarios) {
  return createHash('sha256').update(canonical({
    project: contract.map.project.id, lane, policy: contract.qa.config.lanes[lane], scenarios: [...scenarios].sort(byId),
  })).digest('hex');
}

/** Build and sign one lane's receipt. `results` are classified verdicts, one per planned scenario. */
export function signReceipt({ contract, sha, lane, signer, key, scenarios, results, now = new Date() }) {
  const required = new Map(scenarios.map((s) => [s.id, list(s.requires_engines)]));
  const payload = {
    v: RECEIPT_VERSION,
    repo: contract.map.project.repo,
    head_sha: sha,
    lane,
    signer,
    ran_at: now.toISOString(),
    plan_digest: planDigest(contract, lane, scenarios),
    verdicts: [...results].sort(byId).map((r) => {
      // Only engine names the public contract already declares. Anything else is runner output.
      const engines = [...new Set(required.get(r.id))].filter((e) => list(r.engines_observed).includes(e)).sort();
      return { id: r.id, state: r.state, ...(engines.length && { engines_observed: engines }) };
    }),
  };
  return { payload, signature: signBytes(null, Buffer.from(canonicalPayload(payload)), key).toString('base64') };
}

/** Why a value cannot be a receipt, or null. Checked before any field is used. */
function shapeProblem(receipt) {
  const errors = [];
  if (!isPlainObject(receipt) || !isPlainObject(receipt.payload)) return 'not a receipt object';
  const { payload: p, signature } = receipt;
  checkAllowedKeys(receipt, RECEIPT_KEYS, 'receipt', errors);
  checkAllowedKeys(p, PAYLOAD_KEYS, 'payload', errors);
  if (errors.length) return 'unknown keys';
  if (p.v !== RECEIPT_VERSION) return 'unsupported version';
  if (![p.repo, p.lane, p.signer, p.plan_digest, signature].every(isString)) return 'missing fields';
  if (!SHA_RE.test(p.head_sha)) return 'malformed head_sha';
  if (!isString(p.ran_at) || Number.isNaN(Date.parse(p.ran_at)) || new Date(p.ran_at).toISOString() !== p.ran_at) return 'malformed ran_at';
  if (!Array.isArray(p.verdicts) || !p.verdicts.length) return 'no verdicts';
  for (const v of p.verdicts) {
    if (!isPlainObject(v) || !isString(v.id) || !QA_STATES.includes(v.state)) return 'malformed verdict';
    checkAllowedKeys(v, VERDICT_KEYS, 'verdict', errors);
    if (errors.length) return 'unknown verdict keys';
    if (v.engines_observed !== undefined && !(Array.isArray(v.engines_observed) && v.engines_observed.every(isString))) return 'malformed engines';
  }
  if (new Set(p.verdicts.map((v) => v.id)).size !== p.verdicts.length) return 'duplicate scenario IDs';
  return null;
}

/** Signature, signer and repository. Says nothing yet about the commit or the scenarios. Returns a problem, or null. */
function authenticityProblem(receipt, { repo, signers, now }) {
  const shape = shapeProblem(receipt);
  if (shape) return shape;
  const { payload: p, signature } = receipt;
  const signer = list(signers).find((s) => s.id === p.signer);
  if (!signer) return 'signer is not in the trusted config';
  if (!signer.lanes.includes(p.lane)) return 'signer is not authorized for this lane';
  const key = createPublicKey({ key: Buffer.from(signer.public_key, 'base64'), format: 'der', type: 'spki' });
  if (!verifyBytes(null, Buffer.from(canonicalPayload(p)), key, Buffer.from(signature, 'base64'))) return 'signature does not verify';
  if (p.repo.toLowerCase() !== repo.toLowerCase()) return 'receipt belongs to another repository';
  // A future date would outrank every later run.
  if (Date.parse(p.ran_at) > now.getTime() + MAX_CLOCK_SKEW_MS) return 'ran_at is in the future';
  return null;
}

/** Check an authentic receipt against the contract at its own commit. Returns a problem, or null. */
function planProblem({ payload: p }, contract) {
  const known = new Map(qaScenarios(contract.qa).map((x) => [x.scenario.id, x.scenario]));
  const scenarios = p.verdicts.map((v) => known.get(v.id));
  if (!scenarios.every((s) => s?.lane === p.lane) || planDigest(contract, p.lane, scenarios) !== p.plan_digest) {
    return 'plan does not match the contract at its commit';
  }
  for (const [i, v] of p.verdicts.entries()) {
    const s = scenarios[i];
    if ((v.state === 'PASS' && s.gap) || (['GAP', 'CLOSED'].includes(v.state) && !s.gap)) return `state ${v.state} contradicts the gap of its scenario`;
    if (v.state === 'PASS' && !list(s.requires_engines).every((e) => list(v.engines_observed).includes(e))) return 'PASS without every required engine';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Private files: signing keys and the local receipt cache
// ---------------------------------------------------------------------------

function pathPart(value, label) {
  if (typeof value !== 'string' || !PATH_PART_RE.test(value)) fail(`${label} must be kebab-case to name a private QA file`, 'INVALID_ID');
  return value;
}

export function defaultKeyPath(project, signer) {
  return join(homedir(), '.config/daedalus/qa-keys', `${pathPart(project, 'project.id')}-${pathPart(signer, 'signer')}.pem`);
}

export function receiptDir(project, sha) {
  const dir = join(homedir(), '.local/share/t3-workflow/qa', pathPart(project, 'project.id'));
  return dirname(resolveOutsideGit(join(sha ? join(dir, sha) : dir, 'any.json'), 'QA receipt cache', 'RECEIPT_IN_REPO'));
}

/** Load the private key and prove it can sign for every lane, before anything expensive runs. */
export function loadSigner({ contract, signer: id, key: keyPath, lanes }) {
  const { config } = contract.qa;
  const signer = list(config.signers).find((s) => s.id === id);
  if (!signer) fail(`Signer "${id}" is not in signers of ${QA_CONFIG_PATH} at HEAD`, 'UNKNOWN_SIGNER');
  const denied = lanes.filter((lane) => !signer.lanes.includes(lane));
  if (denied.length) {
    fail(`Signer "${id}" is not authorized for lane ${denied.join(', ')}. Pass --lane for a lane it covers, or add the lane to its entry in ${QA_CONFIG_PATH}`, 'LANE_NOT_AUTHORIZED');
  }
  if (!REPO_RE.test(contract.map.project.repo ?? '')) fail('Signing needs project.repo as <owner/name> in map.json', 'MISSING_REPO');
  const path = resolveOutsideGit(keyPath ?? defaultKeyPath(contract.map.project.id, id), 'QA signing key', 'KEY_IN_REPO');
  if (!existsSync(path)) fail(`Missing QA signing key: ${path}`, 'MISSING_KEY');
  let key;
  let publicKey;
  try {
    key = createPrivateKey(readFileSync(path));
    publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
  } catch {
    fail(`Cannot read an unencrypted private key from ${path}`, 'INVALID_KEY');
  }
  if (publicKey !== signer.public_key) fail(`The key at ${path} does not match the public key of signer "${id}"`, 'KEY_MISMATCH');
  return key;
}

const receiptsIn = (data) => (Array.isArray(data) ? data : [data]);

/** Keep every receipt at this commit that still adds something, so a narrow rerun cannot erase a full one. */
export function storeReceipt(project, receipt) {
  const { head_sha: sha, lane, signer, verdicts, ran_at: ranAt } = receipt.payload;
  const path = join(receiptDir(project, sha), `${pathPart(lane, 'lane')}-${pathPart(signer, 'signer')}.json`);
  const covered = new Set(verdicts.map((v) => v.id));
  const kept = existsSync(path)
    ? receiptsIn(readJsonFile(path, `receipt file ${path}`)).filter((r) => {
      const p = r?.payload;
      return p?.lane !== lane || p?.signer !== signer || p.ran_at > ranAt || !list(p?.verdicts).every((v) => covered.has(v?.id));
    })
    : [];
  writeFileAtomic(path, `${JSON.stringify([...kept, receipt], null, 2)}\n`, { mode: 0o600 });
  return path;
}

/** Every receipt under a directory. An unreadable file is reported as an invalid receipt, never skipped. */
function readReceipts(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.json')).sort()
    .filter((f) => statSync(join(dir, f)).isFile())
    .flatMap((file) => {
      try {
        return receiptsIn(JSON.parse(readFileSync(join(dir, file), 'utf8'))).map((receipt) => ({ receipt, source: file, trusted: true }));
      } catch {
        return [{ receipt: null, source: file, trusted: true }];
      }
    });
}

// ---------------------------------------------------------------------------
// GitHub commit comments
// ---------------------------------------------------------------------------

// Runs in a child process so that the lookup stays synchronous, like `gh`. The token travels only in the environment.
const REST_CLIENT = `
let input = ''; for await (const chunk of process.stdin) input += chunk;
const { method, path, body } = JSON.parse(input);
const res = await fetch((process.env.GITHUB_API_URL || 'https://api.github.com') + '/' + path, {
  method, body, headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) },
});
const text = await res.text();
if (!res.ok) { console.error('HTTP ' + res.status + ' ' + text.slice(0, 200)); process.exit(1); }
process.stdout.write(text);`;

const EXEC = { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 60_000 };
const defaultRunGh = (args, { cwd, input = '' }) => execFileSync('gh', args, { ...EXEC, cwd, input });

function callGitHub(path, { method = 'GET', body, cwd, runGh = defaultRunGh }) {
  const input = body === undefined ? undefined : JSON.stringify(body);
  try {
    try {
      return JSON.parse(runGh(['api', ...(input === undefined ? [] : ['--method', method, '--input', '-']), path], { cwd, input }));
    } catch (err) {
      if (err.code !== 'ENOENT' || !(process.env.GH_TOKEN || process.env.GITHUB_TOKEN)) throw err;
      return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', REST_CLIENT], {
        ...EXEC, input: JSON.stringify({ method, path, body: input }),
      }));
    }
  } catch (err) {
    const detail = String(err?.stderr || err?.message || err).trim().split('\n')[0];
    return fail(`GitHub API ${method} ${path} failed: ${detail}`, 'GITHUB_FAILED');
  }
}

function checkRepo(repo) {
  if (!REPO_RE.test(repo ?? '')) fail('Expected a GitHub repository as <owner/name>, from --repo or project.repo in map.json', 'MISSING_REPO');
  return repo;
}

const countStates = (verdicts) => QA_STATES.map((s) => [s, verdicts.filter((v) => v.state === s).length])
  .filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(', ');

export function renderReceiptComment(receipt) {
  const { lane, signer, verdicts } = receipt.payload;
  return `${RECEIPT_MARKER}\n**QA receipt** \`${lane}\` by \`${signer}\`: ${countStates(verdicts)}\n\n\`\`\`json\n${JSON.stringify(receipt)}\n\`\`\`\n`;
}

/** Fail before a long run when its receipt could not be attached to the commit afterwards. */
export function assertPublishable(contract, sha, { cwd, runGh } = {}) {
  const repo = checkRepo(contract.map.project.repo);
  try {
    callGitHub(`repos/${repo}/commits/${sha}`, { cwd, runGh });
  } catch (err) {
    fail(`Commit ${sha.slice(0, 12)} cannot be read on GitHub, so its receipt has nowhere to go. Push it first. ${err.message}`, err.code);
  }
}

export function publishReceipt(receipt, { cwd, runGh } = {}) {
  const { repo, head_sha: sha } = receipt.payload;
  const body = renderReceiptComment(receipt);
  if (body.length > MAX_COMMENT_CHARS) fail('The receipt is too large for one commit comment', 'RECEIPT_TOO_LARGE');
  return callGitHub(`repos/${checkRepo(repo)}/commits/${sha}/comments`, { method: 'POST', body: { body }, cwd, runGh }).html_url;
}

/** Receipts in the comments of one commit, or of every commit when no SHA is given. */
function fetchReceipts(repo, sha, { cwd, runGh }) {
  const path = `repos/${checkRepo(repo)}/${sha ? `commits/${sha}/` : ''}comments`;
  const found = [];
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) fail(`More than ${MAX_PAGES * PAGE_SIZE} commit comments in ${repo}`, 'GITHUB_FAILED');
    const comments = callGitHub(`${path}?per_page=${PAGE_SIZE}&page=${page}`, { cwd, runGh });
    if (!Array.isArray(comments)) fail('GitHub returned no comment list', 'GITHUB_FAILED');
    for (const comment of comments) {
      if (typeof comment?.body !== 'string' || !comment.body.startsWith(RECEIPT_MARKER)) continue;
      let receipt = null;
      try {
        receipt = JSON.parse(comment.body.match(/```json\r?\n(.*?)\r?\n```/s)?.[1] ?? '');
      } catch { /* Reported as an invalid receipt below. */ }
      found.push({ receipt, source: `comment ${comment.id}`, trusted: TRUSTED_AUTHORS.has(comment.author_association) });
    }
    if (comments.length < PAGE_SIZE) return found;
  }
}

/** Receipts from every requested source. An unreachable GitHub only means fewer receipts, which fails closed. */
function collectReceipts({ dir, github }) {
  const found = dir ? readReceipts(dir) : [];
  if (!github) return { found };
  try {
    return { found: [...found, ...fetchReceipts(github.repo, github.sha, github)] };
  } catch (err) {
    return { found, error: err.message };
  }
}

/** The newest verdict per scenario. On a tie the worse one wins. */
function latestVerdicts(receipts) {
  const latest = new Map();
  for (const { payload: p } of receipts) {
    for (const v of p.verdicts) {
      const old = latest.get(v.id);
      if (!old || p.ran_at > old.ran_at || (p.ran_at === old.ran_at && !ALLOWED_STATES.has(v.state))) {
        latest.set(v.id, { id: v.id, state: v.state, lane: p.lane, sha: p.head_sha, signer: p.signer, ran_at: p.ran_at });
      }
    }
  }
  return latest;
}

// ---------------------------------------------------------------------------
// Pull request gate
// ---------------------------------------------------------------------------

/**
 * Verify the signed lanes that `base..head` makes due. Signers and lane policy come from the base commit only, so a pull
 * request cannot vouch for itself. Reads git objects, never the checkout.
 * `status` is `satisfied`, `blocked`, or `pending` when the only problem is a receipt that has not arrived.
 */
export function verifyQa(dir, {
  base: baseRef, head: headRef = 'HEAD', lane, receipts, gh = false, repo: repoOption, runGh, now = new Date(),
} = {}) {
  const root = resolve(dir ?? process.cwd());
  const due = computeDue(root, { base: baseRef, head: headRef });
  const trusted = readContractAt(root, due.base);
  const head = readContractAt(root, due.head);
  const out = {
    status: 'satisfied', base: due.base, head: due.head, required: [], satisfied: [], missing: [], blocking: [], rejected: [],
    notices: [], regressions: due.regressions,
  };
  const finish = () => {
    const invalid = out.rejected.some((r) => r.trusted && !r.stale);
    if (out.regressions.length || out.blocking.length || (out.missing.length && invalid)) out.status = 'blocked';
    else if (out.missing.length) out.status = 'pending';
    return out;
  };
  if (trusted.qa?.config === undefined) {
    out.notices.push(`The base commit has no ${QA_CONFIG_PATH}, so no signer is trusted yet. Signed lanes are enforced from the next pull request on.`);
    return finish();
  }
  assertValidContract(trusted, due.base);

  if (head.qa?.config === undefined) return finish();

  const { lanes, signers = [] } = trusted.qa.config;
  const headLanes = head.qa.config.lanes;
  if (lane !== undefined && !Object.hasOwn(lanes, lane) && !Object.hasOwn(headLanes, lane)) fail(`Unknown lane "${lane}"`, 'UNKNOWN_LANE');
  // The comparison starts at the merge base, so a branch from before a signed scenario existed would never have to prove it.
  const isSigned = (qa, s) => s?.tier === 'offline' && qa?.config?.lanes?.[s.lane]?.proof === 'signed';
  const byScenario = (qa) => new Map(qaScenarios(qa).map((x) => [x.scenario.id, x.scenario]));
  const atHead = byScenario(head.qa);
  const fork = readContractAt(root, due.merge_base).qa;
  const atFork = byScenario(fork);
  for (const [id, s] of byScenario(trusted.qa)) {
    if (!isSigned(trusted.qa, s) || (lane !== undefined && s.lane !== lane)) continue;
    // A scenario the branch started with and then weakened is a contract regression, which needs a decision instead.
    if (isSigned({ config: trusted.qa.config }, atHead.get(id)) || isSigned(fork, atFork.get(id))) continue;
    out.blocking.push({ id, lane: s.lane, reason: 'became a signed scenario on the base after this branch started. Update the branch' });
  }
  const elsewhere = new Set();
  for (const s of due.due) {
    if (lane !== undefined && s.lane !== lane) continue;
    // A lane that is new in this pull request has no trusted policy, so its own claim to need a signature is honored.
    const policy = Object.hasOwn(lanes, s.lane) ? lanes[s.lane] : headLanes[s.lane];
    if (policy.proof === 'signed') out.required.push({ id: s.id, lane: s.lane });
    else elsewhere.add(s.lane);
  }
  if (elsewhere.size) out.notices.push(`Due scenarios in lane ${[...elsewhere].sort().join(', ')} are proven by CI, not by this check.`);
  const unsignable = new Set(out.required.map((s) => s.lane).filter((id) => !signers.some((x) => x.lanes.includes(id))));
  for (const s of out.required.filter((x) => unsignable.has(x.lane))) {
    out.blocking.push({ ...s, reason: 'no signer in the base config may sign this lane. Land the lane and its signer in an earlier pull request' });
  }
  if (!out.required.length || out.blocking.length) return finish();

  const repo = checkRepo(repoOption ?? trusted.map?.project?.repo);
  const local = receipts !== undefined ? resolve(expandHome(receipts)) : gh ? null : receiptDir(head.map.project.id, due.head);
  if (receipts !== undefined && !existsSync(local)) fail(`Receipt directory not found: ${local}`, 'MISSING_FILE');
  const { found, error } = collectReceipts({ dir: local, github: gh && { repo, sha: due.head, cwd: root, runGh } });
  if (error) out.notices.push(`Receipts on GitHub could not be read. ${error}`);

  const valid = [];
  for (const { receipt, source, trusted: fromTrusted } of found) {
    let reason = authenticityProblem(receipt, { repo, signers, now });
    const stale = !reason && receipt.payload.head_sha !== due.head;
    if (stale) reason = `signed for commit ${receipt.payload.head_sha.slice(0, 12)}, not for the head commit`;
    reason ??= planProblem(receipt, head);
    if (reason) out.rejected.push({ source, reason, trusted: fromTrusted, ...(stale && { stale }) });
    else valid.push(receipt);
  }
  const latest = latestVerdicts(valid);
  for (const s of out.required) {
    const verdict = latest.get(s.id);
    if (!verdict) out.missing.push(s);
    else if (ALLOWED_STATES.has(verdict.state)) out.satisfied.push({ ...s, state: verdict.state, signer: verdict.signer });
    else out.blocking.push({ ...s, state: verdict.state, signer: verdict.signer, reason: `${verdict.state} in the latest receipt` });
  }
  return finish();
}

export const verifyExitCode = (res) => ({ satisfied: 0, blocked: 1, pending: 2 })[res.status];

export function formatVerify(res) {
  const section = (title, rows, line) => (rows.length ? [`${title} (${rows.length}):`, ...rows.map((r) => `  - ${line(r)}`)] : []);
  return [
    `QA verify ${res.base.slice(0, 12)}..${res.head.slice(0, 12)}: ${res.status.toUpperCase()} · ${res.satisfied.length}/${res.required.length} signed scenarios satisfied`,
    ...res.notices.map((n) => `  note: ${n}`),
    ...section('Missing receipts', res.missing, (s) => `${s.id} [${s.lane}]`),
    ...section('Blocking verdicts', res.blocking, (s) => `${s.id} [${s.lane}] ${s.reason}`),
    ...section('Rejected receipts', res.rejected, (r) => `${r.source}: ${r.reason}${r.trusted || r.stale ? '' : ' (ignored, the author has no write access)'}`),
    ...section('Contract regressions', res.regressions, (r) => `[${r.rule}] ${r.message}`),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Milestone and audit coverage
// ---------------------------------------------------------------------------

/**
 * Find the signed verdict that covers each scenario at `target`. A receipt from an ancestor still counts while nothing
 * since then made its scenario due. The nearest commit with a usable receipt decides, so an old pass cannot hide a newer failure.
 * `scope` is `full` for the offline tier, or `release` to add the core live and manual journeys.
 */
export function checkCoverage(dir, { target: targetRef = 'HEAD', scope = 'full', exact = false, gh = false, runGh, now = new Date() } = {}) {
  const root = resolve(dir);
  if (probeGitRepo(root) !== 'repo') fail('QA receipts need a git repository', 'GIT_FAILED');
  const target = resolveRef(root, targetRef, 'target');
  const contract = readContractAt(root, target);
  if (contract.qa?.config === undefined) fail(`${QA_CONFIG_PATH} is not committed at ${target.slice(0, 12)}`, 'QA_NOT_ADOPTED');
  assertValidContract(contract, target);
  const required = selectScope(contract, scope);
  const open = new Map(required.map((s) => [s.id, s]));
  const res = { target, required: required.length, verdicts: [], missing: [], warnings: [] };
  if (!open.size) return res;

  const { project } = contract.map;
  const { found, error } = collectReceipts({
    dir: receiptDir(project.id, exact ? target : undefined),
    github: gh && { repo: project.repo, sha: exact ? target : undefined, cwd: root, runGh },
  });
  if (error) res.warnings.push(`QA receipts on GitHub could not be read. ${error}`);

  const order = new Map((exact ? [target] : gitText(root, ['rev-list', '--topo-order', target]).trim().split('\n')).map((sha, i) => [sha, i]));
  const commits = new Map();
  const rejected = new Map();
  const reject = (reason) => rejected.set(reason, (rejected.get(reason) ?? 0) + 1);
  for (const { receipt, trusted } of found) {
    const problem = authenticityProblem(receipt, { repo: project.repo, signers: contract.qa.config.signers, now });
    if (problem) {
      if (trusted) reject(problem);
    } else if (order.has(receipt.payload.head_sha)) {
      const sha = receipt.payload.head_sha;
      commits.set(sha, [...(commits.get(sha) ?? []), receipt]);
    }
  }

  const stale = new Map();
  for (const sha of [...commits.keys()].sort((a, b) => order.get(a) - order.get(b))) {
    if (!open.size) break;
    const at = sha === target ? contract : readContractAt(root, sha);
    const usable = commits.get(sha).filter((receipt) => {
      const problem = at.qa?.config === undefined ? 'its commit has no QA config' : planProblem(receipt, at);
      if (problem) reject(problem);
      return !problem;
    });
    const latest = latestVerdicts(usable);
    if (![...latest.keys()].some((id) => open.has(id))) continue;
    // Being core makes a scenario due on every pull request. It does not make an old result wrong.
    const changed = new Map(sha === target ? [] : computeDue(root, { base: sha, head: target, tiers: ['offline', 'live', 'manual'] }).due
      .map((s) => [s.id, s.reasons.filter((r) => r !== 'core')]).filter(([, reasons]) => reasons.length));
    for (const [id, verdict] of latest) {
      if (!open.has(id)) continue;
      if (changed.has(id)) {
        if (!stale.has(id)) stale.set(id, `has only a stale receipt from ${sha.slice(0, 12)} (${changed.get(id).join(', ')})`);
        continue;
      }
      res.verdicts.push(verdict);
      open.delete(id);
    }
  }
  for (const [reason, n] of rejected) res.warnings.push(`ignored ${n} QA receipt${n === 1 ? '' : 's'}: ${reason}`);
  res.verdicts.sort(byId);
  res.missing = [...open.values()].map((s) => ({ id: s.id, lane: s.lane, tier: s.tier, reason: stale.get(s.id) ?? `has no valid receipt (${s.tier})` }));
  return res;
}

/** `full` is every offline scenario. `release` adds the core live and manual ones, whose number the contract caps. */
export function selectScope(contract, scope) {
  return qaScenarios(contract.qa).map((x) => x.scenario)
    .filter((s) => s.tier === 'offline' || (scope === 'release' && s.core === true));
}
