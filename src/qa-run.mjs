import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { isPlainObject, probeGitRepo } from './check.mjs';
import { assertPublishable, loadSigner, publishReceipt, receiptDir, selectScope, signReceipt, storeReceipt } from './qa-proof.mjs';
import { QA_CONFIG_PATH, assertValidContract, computeDue, gitText, readContractAt, resolveRef } from './qa.mjs';
import { DesignMapError } from './schema.mjs';

export const PROTOCOL_VERSION = 1;
export const QA_SCOPES = ['due', 'full', 'release'];
export const DEFAULT_TIMEOUT_S = 600;
const OUTCOMES = ['pass', 'fail', 'blocked'];
const KILL_GRACE_MS = 2_000;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_OBSERVED = 2_000;

const list = (value) => (Array.isArray(value) ? value : []);
const isPassing = (state) => state === 'PASS' || state === 'GAP';

function fail(message, code) {
  throw new DesignMapError(message, { code });
}

// ---------------------------------------------------------------------------
// Classification. A runner reports what it saw. Only this code turns that into a verdict.
// ---------------------------------------------------------------------------

/** Read protocol v1 output. Any problem here means the run as a whole cannot be trusted. */
export function parseOutcomes(stdout, ids) {
  const known = new Set(ids);
  const outcomes = new Map();
  const problems = [];
  for (const [i, line] of stdout.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const at = `stdout line ${i + 1}`;
    let data;
    try {
      data = JSON.parse(line);
    } catch {
      problems.push(`${at} is not JSON`);
      continue;
    }
    const valid = isPlainObject(data) && typeof data.id === 'string' && OUTCOMES.includes(data.outcome) &&
      (data.exit == null || Number.isInteger(data.exit)) &&
      (data.observed === undefined || typeof data.observed === 'string') &&
      (data.engines_observed === undefined || (Array.isArray(data.engines_observed) && data.engines_observed.every((e) => typeof e === 'string')));
    if (!valid) problems.push(`${at} is not a protocol ${PROTOCOL_VERSION} verdict`);
    else if (!known.has(data.id)) problems.push(`${at} names scenario "${data.id}", which was not requested`);
    else if (outcomes.has(data.id)) problems.push(`${at} repeats scenario "${data.id}"`);
    else outcomes.set(data.id, data);
  }
  return { outcomes, problems };
}

function matchesGap({ expected_failure: expected }, outcome) {
  const observed = outcome.observed ?? '';
  const text = expected.error !== undefined ? observed.includes(expected.error) : new RegExp(expected.pattern).test(observed);
  return text && (expected.exit === undefined || expected.exit === outcome.exit);
}

/** One scenario's verdict. `laneFailure` is set when its run crashed, timed out or broke the protocol. */
export function classify(scenario, outcome, laneFailure) {
  if (outcome?.outcome === 'blocked') return { state: 'BLOCKED', reason: 'the runner reported a missing prerequisite' };
  if (laneFailure) return laneFailure;
  if (!outcome) return { state: 'FAIL', reason: 'the runner returned no verdict' };
  if (outcome.outcome === 'pass') {
    const missing = list(scenario.requires_engines).filter((e) => !list(outcome.engines_observed).includes(e));
    if (missing.length) return { state: 'FAIL', reason: `required engine not observed: ${missing.join(', ')}` };
    return scenario.gap ? { state: 'CLOSED', reason: 'the gap now passes. Delete it from the scenario' } : { state: 'PASS' };
  }
  if (!scenario.gap) return { state: 'FAIL', reason: 'the scenario failed' };
  return matchesGap(scenario.gap, outcome)
    ? { state: 'GAP', reason: `known gap, owner ${scenario.gap.owner}` }
    : { state: 'FAIL', reason: 'the failure differs from the expected_failure of the gap' };
}

// ---------------------------------------------------------------------------
// Runners
// ---------------------------------------------------------------------------

/** Run a command without a shell, in its own process group so that a timeout also stops what it started. */
export function runCommand([cmd, ...args], { cwd, input, timeoutMs, graceMs = KILL_GRACE_MS, maxBytes = MAX_STDOUT_BYTES, stderr = 'inherit' }) {
  return new Promise((done) => {
    const posix = process.platform !== 'win32';
    const child = spawn(cmd, args, { cwd, shell: false, detached: posix, windowsHide: true, stdio: ['pipe', 'pipe', stderr] });
    const chunks = [];
    let bytes = 0;
    let problem = null;
    let killTimer;
    const kill = (signal) => {
      try {
        if (posix && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch { /* The group is already gone. */ }
    };
    const stop = (reason) => {
      if (problem) return;
      problem = reason;
      kill('SIGTERM');
      killTimer = setTimeout(() => {
        kill('SIGKILL');
        // A process that left the group can still hold the pipe open.
        child.stdout.destroy();
      }, graceMs);
    };
    const timer = setTimeout(() => stop({ state: 'FAIL', reason: `the runner timed out after ${timeoutMs / 1000}s` }), timeoutMs);
    const interrupt = (signal) => {
      kill('SIGKILL');
      process.exit(signal === 'SIGINT' ? 130 : 143);
    };
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    const finish = (result) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
      done({ stdout: Buffer.concat(chunks).toString('utf8'), ...result });
    };
    child.stdin.on('error', () => { /* The runner may exit without reading its input. */ });
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) stop({ state: 'FAIL', reason: 'the runner wrote too much to stdout' });
      else chunks.push(chunk);
    });
    child.once('error', (err) => {
      if (child.pid === undefined) finish({ failure: { state: 'BLOCKED', reason: `the runner could not start: ${err.code ?? err.message}` } });
    });
    // Anything the runner left behind would otherwise keep the pipe, or a server, alive.
    child.once('exit', () => kill('SIGKILL'));
    child.once('close', (code, signal) => {
      const crashed = code === 0 ? null : { state: 'FAIL', reason: `the runner exited with ${signal ?? code}` };
      finish({ failure: problem ?? crashed });
    });
    child.stdin.end(input);
  });
}

async function runCommandLane(lane, scenarios, { root, sha, config }) {
  const pick = ({ id, title, cards, entry, tier, input, expect, requires_engines: engines = [] }) =>
    ({ id, title, cards, entry, tier, input, expect, requires_engines: engines });
  const { stdout, failure } = await runCommand(config.runner, {
    cwd: root,
    input: `${JSON.stringify({ protocol: PROTOCOL_VERSION, sha, lane, scenarios: scenarios.map(pick) })}\n`,
    timeoutMs: (config.timeout_s ?? DEFAULT_TIMEOUT_S) * 1000,
  });
  const { outcomes, problems } = parseOutcomes(stdout, scenarios.map((s) => s.id));
  const broken = problems.length ? { state: 'FAIL', reason: `the runner broke the protocol: ${problems.slice(0, 3).join('; ')}` } : null;
  return { outcomes, failure: failure ?? broken };
}

/** Ask on the terminal. Returns null when the input closes. */
function terminalAsk() {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const closed = new Promise((done) => { rl.once('close', () => done(null)); });
  return {
    ask: (question) => Promise.race([new Promise((done) => { rl.question(question, done); }), closed]),
    say: (text) => process.stderr.write(`${text}\n`),
    close: () => rl.close(),
  };
}

async function runPromptLane(lane, scenarios, io) {
  const ask = async (question) => {
    const answer = await io.ask(question);
    if (answer === null) fail('The prompt closed before every scenario was judged. Nothing was recorded', 'PROMPT_CLOSED');
    return answer.trim();
  };
  const outcomes = new Map();
  for (const [i, s] of scenarios.entries()) {
    io.say(`\n[${lane} ${i + 1}/${scenarios.length}] ${s.id} (${s.tier}, ${s.entry})\n  ${s.title}\n  Do:     ${JSON.stringify(s.input)}\n  Expect: ${s.expect}`);
    let outcome;
    while (!outcome) {
      const answer = (await ask('PASS, FAIL or BLOCKED? ')).toLowerCase();
      outcome = OUTCOMES.find((o) => answer === o || answer === o[0]);
    }
    let observed = '';
    while (!observed) observed = await ask('What did you observe? ');
    const result = { id: s.id, outcome, observed };
    if (outcome === 'pass' && list(s.requires_engines).length) {
      const answer = await ask(`Did you confirm that each of these really ran: ${s.requires_engines.join(', ')}? [y/N] `);
      if (/^y(es)?$/i.test(answer)) result.engines_observed = [...s.requires_engines];
    }
    if (outcome === 'fail' && s.gap?.expected_failure.exit !== undefined) {
      const answer = await ask('Exit code? ');
      if (/^-?\d+$/.test(answer)) result.exit = Number(answer);
    }
    outcomes.set(s.id, result);
  }
  return { outcomes, failure: null };
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

function plan(root, sha, { scope, base, prior, lane }) {
  const contract = readContractAt(root, sha);
  const due = scope === 'due' ? computeDue(root, { base, head: sha, prior }) : null;
  const config = contract.qa?.config;
  // `computeDue` already reported a deleted config as a regression.
  if (config === undefined) {
    if (!due) fail(`No ${QA_CONFIG_PATH} at ${sha.slice(0, 12)}. Run \`daedalus qa init\` and commit the result`, 'QA_NOT_ADOPTED');
    return { contract, due, selected: [], skipped: [] };
  }
  if (!due) assertValidContract(contract, sha);
  if (lane !== undefined && !Object.hasOwn(config.lanes, lane)) fail(`Unknown lane "${lane}". Known: ${Object.keys(config.lanes).join(', ')}`, 'UNKNOWN_LANE');
  const ids = due && new Set(due.due.map((s) => s.id));
  const inScope = selectScope(contract, scope).filter((s) => !ids || ids.has(s.id));
  const selected = inScope.filter((s) => lane === undefined || s.lane === lane);
  return { contract, due, selected, skipped: inScope.filter((s) => !selected.includes(s)) };
}

const uncommitted = (root) =>
  gitText(root, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']).trim() !== '';

/**
 * Run a scope of the committed contract against the checkout and classify every scenario.
 * Every refusal happens before the first runner starts.
 */
export async function runQa(dir, {
  scope: scopeOption, lane, base, head, prior = [], sign, key, publish = false, authorizeLive = false,
  isTTY = Boolean(process.stdin.isTTY), prompt = terminalAsk, runGh, now,
} = {}) {
  const root = resolve(dir ?? process.cwd());
  const scope = scopeOption ?? (base !== undefined ? 'due' : undefined);
  if (!QA_SCOPES.includes(scope)) fail(`qa run needs --base <ref>, or --scope with one of ${QA_SCOPES.join(', ')}`, 'USAGE');
  if (scope === 'due' && base === undefined) fail('--scope due needs --base <ref>', 'USAGE');
  if (scope !== 'due' && (base !== undefined || prior.length)) fail(`--base and --prior only apply to --scope due, not ${scope}`, 'USAGE');
  if (sign === undefined && (key !== undefined || publish)) fail('--key and --publish need --sign <signer-id>', 'USAGE');
  if (probeGitRepo(root) !== 'repo') fail('qa run needs a git repository and the git executable', 'GIT_FAILED');

  const sha = resolveRef(root, 'HEAD', 'head');
  if (head !== undefined && resolveRef(root, head, 'head') !== sha) {
    fail(`--head is not the checked out commit ${sha.slice(0, 12)}. Runners execute the checkout, so check it out first`, 'HEAD_MISMATCH');
  }
  const { contract, due, selected, skipped } = plan(root, sha, { scope, base, prior, lane });
  const lanes = new Map();
  for (const s of selected) lanes.set(s.lane, [...(lanes.get(s.lane) ?? []), s]);
  const configOf = (id) => contract.qa.config.lanes[id];

  const live = selected.filter((s) => s.tier === 'live');
  if (live.length && !authorizeLive) {
    fail(`${live.length} live scenarios would call a real model or service: ${live.map((s) => s.id).join(', ')}. Pass --authorize-live once the budget is approved`, 'LIVE_NOT_AUTHORIZED');
  }
  const prompts = [...lanes.keys()].filter((id) => configOf(id).runner === 'prompt');
  if (prompts.length && !isTTY) {
    fail(`Lane ${prompts.join(', ')} asks a person, which needs an interactive terminal. Use --lane to run another lane`, 'NO_TTY');
  }
  const dirty = uncommitted(root);
  const warnings = [...(due?.warnings ?? [])];
  let privateKey;
  if (sign !== undefined) {
    if (dirty) fail('Refusing to sign with uncommitted changes, because the receipt would name a commit that was not tested', 'DIRTY_TREE');
    if (lanes.size) {
      privateKey = loadSigner({ contract, signer: sign, key, lanes: [...lanes.keys()] });
      receiptDir(contract.map.project.id, sha);
      if (publish) assertPublishable(contract, sha, { cwd: root, runGh });
    } else warnings.push('nothing ran, so there is nothing to sign');
  } else if (dirty) warnings.push('uncommitted changes are present. Runners see them, but the scenarios come from the last commit');
  if (skipped.length) warnings.push(`not run here: ${skipped.length} scenarios in lane ${[...new Set(skipped.map((s) => s.lane))].join(', ')}`);

  const results = [];
  const io = prompts.length ? prompt() : null;
  try {
    for (const [id, scenarios] of lanes) {
      const config = configOf(id);
      const { outcomes, failure } = config.runner === 'prompt'
        ? await runPromptLane(id, scenarios, io)
        : await runCommandLane(id, scenarios, { root, sha, config });
      for (const s of scenarios) {
        const outcome = outcomes.get(s.id);
        results.push({
          id: s.id, lane: id, tier: s.tier, ...classify(s, outcome, failure),
          ...(outcome?.exit != null && { exit: outcome.exit }),
          ...(outcome?.observed && { observed: outcome.observed.slice(0, MAX_OBSERVED) }),
          ...(outcome?.engines_observed && { engines_observed: outcome.engines_observed }),
        });
      }
    }
  } finally {
    io?.close();
  }

  const receipts = [];
  if (privateKey) {
    if (resolveRef(root, 'HEAD', 'head') !== sha || uncommitted(root)) {
      fail('The checkout changed during the run, so nothing was signed. Write runner output outside the repository or to an ignored path', 'CHECKOUT_CHANGED');
    }
    const signed = [...lanes].map(([id, scenarios]) => signReceipt({
      contract, sha, lane: id, signer: sign, key: privateKey, scenarios, results: results.filter((r) => r.lane === id), now,
    }));
    // Store everything first, so a failed upload loses nothing.
    for (const receipt of signed) receipts.push({ lane: receipt.payload.lane, path: storeReceipt(contract.map.project.id, receipt) });
    if (publish) for (const [i, receipt] of signed.entries()) receipts[i].url = publishReceipt(receipt, { cwd: root, runGh });
  }

  const regressions = due?.regressions ?? [];
  const failures = results.filter((r) => !isPassing(r.state)).map((r) => r.id);
  return {
    version: 1, ok: !failures.length && !regressions.length, scope, sha, ...(due && { base: due.base }), ...(lane !== undefined && { lane }),
    results, failures, regressions, receipts, warnings,
  };
}

export function formatRun(res) {
  const counts = new Map();
  for (const r of res.results) counts.set(r.state, (counts.get(r.state) ?? 0) + 1);
  return [
    `QA run ${res.scope} at ${res.sha.slice(0, 12)}: ${res.ok ? 'OK' : 'FAILED'} · ${[...counts].map(([s, n]) => `${n} ${s}`).join(', ') || 'no scenarios'}`,
    ...res.results.map((r) => `  ${r.state.padEnd(7)} ${r.id} [${r.lane}]${r.reason ? `: ${r.reason}` : ''}${r.state !== 'PASS' && r.observed ? ` (observed: ${r.observed.replace(/\s+/g, ' ').slice(0, 200)})` : ''}`),
    ...(res.regressions.length ? [`Contract regressions (${res.regressions.length}):`, ...res.regressions.map((r) => `  - [${r.rule}] ${r.message}`)] : []),
    ...res.receipts.map((r) => `  signed ${r.lane} -> ${r.url ?? r.path}`),
  ].join('\n');
}
