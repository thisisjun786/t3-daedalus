import { strict as assert } from 'node:assert';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createSigner } from '../src/qa-cli.mjs';
import {
  RECEIPT_MARKER, canonicalPayload, checkCoverage, publishReceipt, receiptDir, renderReceiptComment, storeReceipt, verifyExitCode, verifyQa,
} from '../src/qa-proof.mjs';
import { classify, parseOutcomes, runCommand, runQa } from '../src/qa-run.mjs';
import { DEFAULT_POLICY } from '../src/schema.mjs';

const BIN = fileURLToPath(new URL('../bin/daedalus.mjs', import.meta.url));
const MAP = '.design-map/map.json';
const DECISIONS = '.design-map/decisions.json';
const CONFIG = '.design-map/qa/config.json';
const FEATURE = '.design-map/qa/features/alpha.json';

const temps = [];
const home = process.env.HOME;
function temp(prefix = 'qa-proof-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}
// Keys and receipts live under the home directory, so every test gets its own.
before(() => { process.env.HOME = temp('qa-home-'); });
beforeEach(() => { delete process.env.QA_PLAN; });
after(() => {
  process.env.HOME = home;
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const write = (root, path, data) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`);
};
const edit = (root, path, fn) => {
  const data = JSON.parse(readFileSync(join(root, path), 'utf8'));
  fn(data);
  write(root, path, data);
};
const git = (root, ...args) => execFileSync('git', [
  '-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args,
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root, message = 'change') => {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
};
const rejects = (promise, code) => assert.rejects(promise, (err) => {
  assert.equal(err.code, code, err.stack);
  return true;
});

const RUNNER = `
import { appendFileSync, readFileSync } from 'node:fs';
const request = JSON.parse(readFileSync(0, 'utf8'));
if (process.env.QA_LOG) appendFileSync(process.env.QA_LOG, JSON.stringify(request) + '\\n');
const plan = JSON.parse(process.env.QA_PLAN ?? '{}');
console.error('private diagnostic');
for (const s of request.scenarios) {
  const line = Object.hasOwn(plan, s.id) ? plan[s.id] : { outcome: 'pass', exit: 0, observed: 'private output', engines_observed: [...s.requires_engines, 'private-engine'] };
  if (line) console.log(typeof line === 'string' ? line : JSON.stringify({ id: s.id, ...line }));
}
process.exitCode = plan.exit ?? 0;
`;

const card = (id, name) => ({
  id, kind: 'mechanism', tier: 'P1', engine: 'core', title: `Title ${id}`, refs: [], adrs: ['0001'], status: 'in_progress',
  scene: 'Scene text.', must_keep: ['Keep one', 'Keep two'], not_enough: ['Shallow one', 'Shallow two'],
  current_gap: 'Something is missing.', evidence: [], target_repo: 'org/demo', live_paths: [`src/${name}`], ignore_paths: [],
  done_when: ['Works (test)', 'Works twice (test)'], issues: [],
});
const scenario = (id, cards, rest = {}) => ({
  id, title: `Title ${id}`, cards, entry: 'cli', tier: 'offline', lane: 'mac', core: false, input: { args: ['run'] }, expect: 'exit 0', ...rest,
});

/** Lane `ci` is proven by CI, `mac` by signature, `person` by hand. One signer may sign all of them. */
function fixture({ signer = true, scenarios } = {}) {
  const root = temp();
  for (const name of ['alpha', 'beta']) write(root, `src/${name}/index.mjs`, `export const ${name} = 1;\n`);
  write(root, 'runner.mjs', RUNNER);
  write(root, MAP, {
    version: 2, project: { id: 'demo', name: 'Demo', repo: 'org/demo', workspace: 'none' }, policy: { ...DEFAULT_POLICY },
    engines: [{ id: 'core', group: 'module', name: 'Core', alias: '', role: 'Runs things.', live_paths: ['src'], ignore_paths: [] }],
    items: [card('core/alpha', 'alpha'), card('core/beta', 'beta')],
  });
  write(root, DECISIONS, { version: 1, entries: [] });
  const runner = [process.execPath, 'runner.mjs'];
  write(root, CONFIG, {
    version: 1,
    lanes: { ci: { proof: 'ci', runner, timeout_s: 30 }, mac: { proof: 'signed', runner, timeout_s: 30 }, person: { proof: 'signed', runner: 'prompt' } },
    signers: [], global_paths: [], release_cap: 4, grandfathered: [],
  });
  write(root, FEATURE, {
    name: 'Alpha', reach: ['demo'],
    scenarios: scenarios ?? [
      scenario('alpha.main', ['core/alpha'], { requires_engines: ['renderer'] }),
      scenario('alpha.ci', ['core/alpha'], { lane: 'ci' }),
      scenario('beta.main', ['core/beta']),
      scenario('alpha.live', ['core/alpha'], { tier: 'live', core: true }),
      scenario('beta.live', ['core/beta'], { tier: 'live' }),
      scenario('alpha.manual', ['core/alpha'], { tier: 'manual', lane: 'person', core: true }),
    ],
  });
  git(root, 'init', '-q', '-b', 'main');
  const keyDir = temp('qa-keys-');
  let key;
  if (signer) {
    const created = createSigner(root, 'host', { keyDir });
    key = created.path;
    edit(root, CONFIG, (c) => c.signers.push({ ...created.signer, lanes: ['ci', 'mac', 'person'] }));
  }
  commit(root, 'base');
  git(root, 'checkout', '-q', '-b', 'topic');
  return { root, key, signed: { sign: 'host', key } };
}
const touch = (root, name = 'alpha', text = '2') => {
  write(root, `src/${name}/index.mjs`, `export const ${name} = ${text};\n`);
  return commit(root);
};
const yes = () => ({ ask: async (q) => (/PASS/.test(q) ? 'p' : 'y'), say() {}, close() {} });
const states = (res) => Object.fromEntries(res.results.map((r) => [r.id, r.state]));
const cli = (args, options) => spawnSync(process.execPath, [BIN, 'qa', ...args], { encoding: 'utf8', ...options });

describe('verdict classifier', () => {
  const plain = { id: 'a' };
  const gapped = { id: 'a', gap: { owner: '#1', expected_failure: { error: 'not found: Export', exit: 3 } } };
  const failing = { outcome: 'fail', observed: 'menu item not found: Export.', exit: 3 };
  const crash = { state: 'FAIL', reason: 'crash' };

  it('fills every cell of the verdict table', () => {
    for (const [s, outcome, failure, expected] of [
      [plain, { outcome: 'pass' }, null, 'PASS'],
      [gapped, { outcome: 'pass' }, null, 'CLOSED'],
      [plain, failing, null, 'FAIL'],
      [gapped, failing, null, 'GAP'],
      [gapped, { ...failing, observed: 'segfault' }, null, 'FAIL'],
      [gapped, { ...failing, exit: 1 }, null, 'FAIL'],
      [gapped, { ...failing, exit: undefined }, null, 'FAIL'],
      [gapped, { outcome: 'fail' }, null, 'FAIL'],
      [gapped, failing, crash, 'FAIL'],
      [plain, { outcome: 'blocked' }, null, 'BLOCKED'],
      [gapped, { outcome: 'blocked', observed: failing.observed, exit: 3 }, null, 'BLOCKED'],
      [plain, { outcome: 'pass' }, crash, 'FAIL'],
      [plain, undefined, null, 'FAIL'],
    ]) assert.equal(classify(s, outcome, failure).state, expected, JSON.stringify([s, outcome, failure]));
    const pattern = { id: 'a', gap: { owner: '#1', expected_failure: { pattern: '^boom \\d+$' } } };
    assert.equal(classify(pattern, { outcome: 'fail', observed: 'boom 12' }).state, 'GAP');
    assert.equal(classify(pattern, { outcome: 'fail', observed: 'boom' }).state, 'FAIL');
  });

  it('fails a pass whose required engine was off, even behind a gap', () => {
    for (const s of [plain, gapped]) {
      const needs = { ...s, requires_engines: ['x', 'y'] };
      assert.equal(classify(needs, { outcome: 'pass', engines_observed: ['x'] }).state, 'FAIL');
      assert.equal(classify(needs, { outcome: 'pass' }).state, 'FAIL');
      assert.notEqual(classify(needs, { outcome: 'pass', engines_observed: ['y', 'x', 'z'] }).state, 'FAIL');
    }
  });

  it('accepts only well-formed verdicts for requested scenarios, once each', () => {
    const ok = '{"id":"a","outcome":"pass"}';
    assert.deepEqual(parseOutcomes(`${ok}\r\n\n{"id":"b","outcome":"fail","exit":null}`, ['a', 'b']).problems, []);
    for (const bad of ['npm test', '[]', 'null', '{"id":"a"}', '{"id":"a","outcome":"PASS"}', '{"id":"a","outcome":"pass","exit":"0"}',
      '{"id":"a","outcome":"pass","engines_observed":"x"}', '{"id":"zz","outcome":"pass"}', `${ok}\n${ok}`]) {
      assert.equal(parseOutcomes(bad, ['a']).problems.length, 1, bad);
    }
  });
});

describe('runner process', () => {
  const node = (code, options) => runCommand([process.execPath, '-e', code], { cwd: tmpdir(), input: '', timeoutMs: 20_000, stderr: 'ignore', ...options });

  it('passes arguments without a shell, and reports a missing or crashing runner', async () => {
    const res = await runCommand([process.execPath, '-e', 'console.log(process.argv[1])', '$(echo hi); *'], { cwd: tmpdir(), timeoutMs: 20_000 });
    assert.equal(res.stdout, '$(echo hi); *\n');
    assert.equal(res.failure, null);
    assert.equal((await runCommand(['no-such-runner-xyz'], { cwd: tmpdir(), timeoutMs: 20_000 })).failure.state, 'BLOCKED');
    assert.match((await node('process.exit(4)')).failure.reason, /exited with 4/);
    assert.match((await node('console.log("x".repeat(5000))', { maxBytes: 1000 })).failure.reason, /too much/);
  });

  it('kills the whole process group on a timeout, even when it ignores SIGTERM', { skip: process.platform === 'win32' }, async () => {
    const pidFile = join(temp(), 'pid');
    const child = 'process.on("SIGTERM",()=>{});setInterval(()=>{},1e3)';
    const res = await node(
      `process.on("SIGTERM",()=>{});const c=require("child_process").spawn(process.execPath,["-e",${JSON.stringify(child)}],{stdio:"inherit"});
       require("fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1e3)`,
      { timeoutMs: 1500, graceMs: 100 },
    );
    assert.match(res.failure.reason, /timed out/);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    for (let i = 0; i < 50; i++) {
      try { process.kill(pid, 0); } catch { return; }
      await new Promise((done) => { setTimeout(done, 20); });
    }
    assert.fail('grandchild survived');
  });
});

describe('qa run', () => {
  it('sends protocol v1 and never counts a broken run as a pass', async () => {
    const { root } = fixture();
    const sha = touch(root);
    process.env.QA_LOG = join(temp(), 'log');
    const ok = await runQa(root, { base: 'main' });
    const [request] = readFileSync(process.env.QA_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    delete process.env.QA_LOG;
    assert.equal(ok.ok, true);
    assert.deepEqual(states(ok), { 'alpha.main': 'PASS', 'alpha.ci': 'PASS' });
    assert.deepEqual([request.protocol, request.sha, request.lane], [1, sha, 'mac']);
    assert.deepEqual(Object.keys(request.scenarios[0]), ['id', 'title', 'cards', 'entry', 'tier', 'input', 'expect', 'requires_engines']);

    for (const plan of [
      { 'alpha.main': 'not json' }, { 'alpha.main': null }, { exit: 1 }, { 'alpha.main': '{"id":"ghost","outcome":"pass"}' },
      { 'alpha.main': '{"id":"alpha.main","outcome":"pass"}\n{"id":"alpha.main","outcome":"pass"}' },
      { 'alpha.main': { outcome: 'pass', engines_observed: ['fallback'] } },
    ]) {
      process.env.QA_PLAN = JSON.stringify(plan);
      const res = await runQa(root, { base: 'main', lane: 'mac' });
      assert.deepEqual([res.ok, states(res), res.failures], [false, { 'alpha.main': 'FAIL' }, ['alpha.main']], JSON.stringify(plan));
    }
  });

  it('never selects or starts a paid scenario without authorization', async () => {
    const { root } = fixture();
    touch(root);
    process.env.QA_LOG = join(temp(), 'log');
    const offline = ['alpha.ci', 'alpha.main', 'beta.main'];
    const full = await runQa(root, { scope: 'full' });
    assert.deepEqual(Object.keys(states(full)).sort(), offline);
    const due = await runQa(root, { base: 'main', prior: ['alpha.live'], authorizeLive: true });
    assert.ok(due.results.every((r) => r.tier === 'offline'));
    rmSync(process.env.QA_LOG);

    await rejects(runQa(root, { scope: 'release', isTTY: true, prompt: yes }), 'LIVE_NOT_AUTHORIZED');
    await rejects(runQa(root, { scope: 'release', authorizeLive: true, isTTY: false }), 'NO_TTY');
    assert.equal(existsSync(process.env.QA_LOG), false, 'a refusal starts nothing');
    delete process.env.QA_LOG;
    const release = await runQa(root, { scope: 'release', authorizeLive: true, isTTY: true, prompt: yes });
    // beta.live is not core, so no scope ever runs it.
    assert.deepEqual(Object.keys(states(release)).sort(), [...offline, 'alpha.live', 'alpha.manual'].sort());
    assert.equal(release.ok, true);
  });

  it('records a human verdict, and nothing when the prompt closes', async () => {
    const { root } = fixture({ scenarios: [
      scenario('alpha.main', ['core/alpha'], { lane: 'person', requires_engines: ['x'], gap: { owner: '#1', expected_failure: { error: 'nope', exit: 2 } } }),
    ] });
    const answers = (...list) => () => ({ ask: async () => list.shift() ?? null, say() {}, close() {} });
    const go = (...list) => runQa(root, { scope: 'full', isTTY: true, prompt: answers(...list) });
    assert.equal((await go('maybe', 'f', '', 'it says nope', '2')).results[0].state, 'GAP');
    assert.equal((await go('p', 'fine', 'y')).results[0].state, 'CLOSED');
    assert.equal((await go('p', 'fine', '')).results[0].state, 'FAIL');
    assert.equal((await go('b', 'no device')).results[0].state, 'BLOCKED');
    await rejects(go('p'), 'PROMPT_CLOSED');
    const res = cli(['run', '--scope', 'full', '--dir', root], { input: 'p\nok\n' });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /interactive terminal/);
  });

  it('refuses contradictory options and a head that is not checked out', async () => {
    const { root } = fixture();
    touch(root);
    for (const options of [{}, { scope: 'all' }, { scope: 'due' }, { scope: 'full', base: 'main' }, { scope: 'full', publish: true }]) {
      await rejects(runQa(root, options), 'USAGE');
    }
    await rejects(runQa(root, { base: 'main', head: 'main' }), 'HEAD_MISMATCH');
    await rejects(runQa(root, { base: 'main', lane: 'moon' }), 'UNKNOWN_LANE');
  });

  it('fails on a contract regression, and its report feeds --prior', async () => {
    const { root } = fixture();
    edit(root, FEATURE, (d) => { d.scenarios[2].core = false; d.scenarios.splice(1, 1); });
    commit(root);
    const out = join(temp(), 'report.json');
    process.env.QA_PLAN = JSON.stringify({ 'beta.main': { outcome: 'fail', observed: 'broken' } });
    const res = cli(['run', '--base', 'main', '--out', out, '--dir', root]);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stdout, /scenario-removed/);
    git(root, 'checkout', '-q', '-f', 'main');
    write(root, 'README.md', 'x\n');
    commit(root);
    const next = cli(['run', '--base', 'HEAD~1', '--prior', out, '--json', '--dir', root]);
    assert.deepEqual(JSON.parse(next.stdout).failures, ['beta.main']);
  });
});

describe('signing', () => {
  it('signs a compact receipt outside git that holds no runner output', async () => {
    const { root, signed } = fixture();
    const sha = touch(root);
    const res = await runQa(root, { base: 'main', lane: 'mac', ...signed });
    assert.deepEqual(res.receipts.map((r) => r.path), [join(receiptDir('demo', sha), 'mac-host.json')]);
    const text = readFileSync(res.receipts[0].path, 'utf8');
    assert.doesNotMatch(text, /private/);
    const [{ payload }] = JSON.parse(text);
    assert.equal(JSON.stringify(payload), canonicalPayload(payload));
    assert.deepEqual(Object.keys(payload), ['v', 'repo', 'head_sha', 'lane', 'signer', 'ran_at', 'plan_digest', 'verdicts']);
    assert.deepEqual(payload.verdicts, [{ id: 'alpha.main', state: 'PASS', engines_observed: ['renderer'] }]);
  });

  it('keeps a wider receipt when a narrow rerun follows', async () => {
    const { root, signed } = fixture();
    touch(root);
    await runQa(root, { scope: 'full', lane: 'mac', ...signed });
    const { receipts: [{ path }] } = await runQa(root, { base: 'main', lane: 'mac', ...signed });
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).length, 2);
    await runQa(root, { scope: 'full', lane: 'mac', ...signed });
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).length, 1);
  });

  it('refuses before running: dirty tree, unknown signer, wrong lane, wrong or misplaced key', async () => {
    const { root, key, signed } = fixture();
    touch(root);
    process.env.QA_LOG = join(temp(), 'log');
    const go = (options) => runQa(root, { base: 'main', lane: 'mac', ...signed, ...options });
    write(root, 'untracked.txt', 'x');
    await rejects(go(), 'DIRTY_TREE');
    rmSync(join(root, 'untracked.txt'));
    await rejects(go({ sign: 'ghost' }), 'UNKNOWN_SIGNER');
    await rejects(go({ key: join(dirname(key), 'none.pem') }), 'MISSING_KEY');
    await rejects(go({ key: join(root, 'runner.mjs') }), 'KEY_IN_REPO');
    const other = join(temp(), 'other.pem');
    writeFileSync(other, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
    await rejects(go({ key: other }), 'KEY_MISMATCH');
    edit(root, CONFIG, (c) => { c.signers[0].lanes = ['person']; });
    commit(root);
    await rejects(go(), 'LANE_NOT_AUTHORIZED');
    assert.equal(existsSync(process.env.QA_LOG), false);
    delete process.env.QA_LOG;
  });

  it('refuses a receipt cache inside a git repository', async () => {
    const { root, signed } = fixture();
    touch(root);
    const saved = process.env.HOME;
    process.env.HOME = temp();
    git(process.env.HOME, 'init', '-q');
    try {
      await rejects(runQa(root, { base: 'main', lane: 'mac', ...signed }), 'RECEIPT_IN_REPO');
    } finally {
      process.env.HOME = saved;
    }
  });

  it('signs nothing when the runner changed the checkout or left a new file in it', async () => {
    for (const file of ['src/alpha/index.mjs', 'generated.json']) {
      const { root, signed } = fixture();
      edit(root, CONFIG, (c) => { c.lanes.mac.runner = [process.execPath, '-e', `require("fs").appendFileSync("${file}","//")`]; });
      touch(root);
      await rejects(runQa(root, { base: 'main', lane: 'mac', ...signed }), 'CHECKOUT_CHANGED');
    }
  });

  it('never drops a newer receipt when an older one is stored after it', () => {
    const receipt = (state, ranAt) => ({ payload: { head_sha: 'b'.repeat(40), lane: 'mac', signer: 'host', ran_at: ranAt, verdicts: [{ id: 'a', state }] } });
    storeReceipt('order', receipt('FAIL', '2026-01-01T00:00:01.000Z'));
    const path = storeReceipt('order', receipt('PASS', '2026-01-01T00:00:00.000Z'));
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).map((r) => r.payload.verdicts[0].state), ['FAIL', 'PASS']);
  });
});

describe('qa verify', () => {
  /** A signed run on a topic commit, with its receipt and a directory to hand to the verifier. */
  async function proven(change = (root) => touch(root)) {
    const fx = fixture();
    change(fx.root);
    const res = await runQa(fx.root, { base: 'main', lane: 'mac', ...fx.signed });
    const receipt = JSON.parse(readFileSync(res.receipts[0].path, 'utf8')).at(-1);
    const receipts = temp();
    const check = (list, options) => {
      writeFileSync(join(receipts, 'r.json'), typeof list === 'string' ? list : JSON.stringify(list));
      return verifyQa(fx.root, { base: 'main', receipts, ...options });
    };
    const resign = (payload) => {
      const next = { ...receipt.payload, ...payload };
      return { payload: next, signature: sign(null, Buffer.from(canonicalPayload(next)), readFileSync(fx.key)).toString('base64') };
    };
    return { ...fx, receipt, receipts, check, resign };
  }

  it('accepts a valid receipt, from the cache or a directory, and lists what is missing', async () => {
    const { root, receipt, check } = await proven();
    assert.equal(check([receipt]).status, 'satisfied');
    assert.equal(verifyQa(root, { base: 'main' }).status, 'satisfied', 'the local cache is the default source');
    const pending = check([]);
    assert.deepEqual([pending.status, verifyExitCode(pending), pending.missing], ['pending', 2, [{ id: 'alpha.main', lane: 'mac' }]]);
    const res = cli(['verify', '--base', 'main', '--receipts', temp(), '--dir', root]);
    assert.equal(res.status, 2);
    assert.match(res.stdout, /alpha\.main \[mac\]/);
    assert.equal(cli(['verify', '--base', 'main', '--dir', root]).status, 0);
    assert.equal(cli(['verify', '--dir', root]).status, 1);
  });

  it('rejects forged, foreign, edited and contradictory receipts', async () => {
    const { receipt, check, resign } = await proven();
    const verdict = receipt.payload.verdicts[0];
    const cases = {
      'signature does not verify': { ...receipt, payload: { ...receipt.payload, ran_at: '2026-01-01T00:00:00.000Z' } },
      'another repository': resign({ repo: 'org/fork' }),
      'plan does not match': resign({ verdicts: [verdict, { id: 'beta.main', state: 'PASS' }] }),
      'without every required engine': resign({ verdicts: [{ id: verdict.id, state: 'PASS' }] }),
      contradicts: resign({ verdicts: [{ ...verdict, state: 'GAP' }] }),
      future: resign({ ran_at: '2999-01-01T00:00:00.000Z' }),
      'unknown keys': { ...receipt, note: 'x' },
      'not authorized': resign({ lane: 'moon' }),
      'not in the trusted config': resign({ signer: 'mallory' }),
      'duplicate scenario': resign({ verdicts: [verdict, verdict] }),
      'not a receipt': null,
    };
    for (const [reason, forged] of Object.entries(cases)) {
      const res = check([forged]);
      assert.equal(verifyExitCode(res), 1, reason);
      assert.match(res.rejected[0].reason, new RegExp(reason));
      assert.equal(check([forged, receipt]).status, 'satisfied', 'a valid receipt still counts');
    }
    assert.equal(check('{ broken').status, 'blocked');
  });

  it('ignores a receipt for another commit, and blocks on the latest bad verdict', async () => {
    const { root, receipt, check, resign } = await proven();
    const bad = resign({ verdicts: [{ id: 'alpha.main', state: 'FAIL' }], ran_at: new Date(Date.parse(receipt.payload.ran_at) + 1000).toISOString() });
    assert.deepEqual([check([receipt, bad]).status, check([receipt, bad]).blocking[0].state], ['blocked', 'FAIL']);
    const later = resign({ ran_at: new Date(Date.parse(receipt.payload.ran_at) + 2000).toISOString() });
    assert.equal(check([later, bad]).status, 'satisfied');
    touch(root, 'alpha', '3');
    const res = check([receipt]);
    assert.equal(res.status, 'pending');
    assert.match(res.rejected[0].reason, /not for the head commit/);
  });

  it('takes signers and lane policy from the base commit only', async () => {
    const { root } = fixture({ signer: false });
    const mallory = createSigner(root, 'mallory', { keyDir: temp() });
    edit(root, CONFIG, (c) => c.signers.push(mallory.signer));
    touch(root);
    await runQa(root, { base: 'main', lane: 'mac', sign: 'mallory', key: mallory.path });
    const res = verifyQa(root, { base: 'main' });
    assert.equal(verifyExitCode(res), 1);
    assert.match(res.blocking[0].reason, /no signer in the base config/);

    const fx = fixture();
    const extra = createSigner(fx.root, 'mallory', { keyDir: temp() });
    edit(fx.root, CONFIG, (c) => c.signers.push(extra.signer));
    touch(fx.root);
    await runQa(fx.root, { base: 'main', lane: 'mac', sign: 'mallory', key: extra.path });
    const added = verifyQa(fx.root, { base: 'main' });
    assert.equal(verifyExitCode(added), 1);
    assert.match(added.rejected[0].reason, /not in the trusted config/);
  });

  it('does not let a pull request turn its signed lane into a CI lane', () => {
    const { root } = fixture();
    edit(root, CONFIG, (c) => { c.lanes.mac.proof = 'ci'; });
    touch(root);
    const res = verifyQa(root, { base: 'main', receipts: temp() });
    assert.equal(res.status, 'blocked');
    assert.ok(res.regressions.some((r) => r.rule === 'scenario-proof-downgraded' && r.subject === 'alpha.main'));
    assert.deepEqual(res.required.map((s) => s.id).sort(), ['alpha.main', 'beta.main']);

    const moved = fixture();
    edit(moved.root, FEATURE, (d) => { d.scenarios[0].lane = 'ci'; });
    commit(moved.root);
    assert.deepEqual(verifyQa(moved.root, { base: 'main', receipts: temp() }).regressions.map((r) => r.rule), ['scenario-proof-downgraded']);
  });

  it('blocks a branch that predates a signed scenario, until it is updated', () => {
    const { root } = fixture();
    touch(root);
    git(root, 'checkout', '-q', 'main');
    edit(root, FEATURE, (d) => d.scenarios.push(scenario('alpha.new', ['core/alpha'])));
    commit(root);
    git(root, 'checkout', '-q', 'topic');
    const behind = verifyQa(root, { base: 'main', receipts: temp() });
    assert.equal(behind.status, 'blocked');
    assert.deepEqual(behind.blocking.map((s) => s.id), ['alpha.new']);
    git(root, 'merge', '-q', '-m', 'update', 'main');
    const updated = verifyQa(root, { base: 'main', receipts: temp() });
    assert.deepEqual([updated.status, updated.missing.map((s) => s.id)], ['pending', ['alpha.main', 'alpha.new']]);
  });

  it('finds the local receipt of a pull request that renames the project', async () => {
    const { root, signed } = fixture();
    edit(root, MAP, (m) => { m.project.id = 'my--app'; });
    touch(root);
    await runQa(root, { base: 'main', lane: 'mac', ...signed });
    assert.equal(verifyQa(root, { base: 'main' }).status, 'satisfied');
  });

  it('passes the adoption pull request with a notice', () => {
    const { root } = fixture();
    git(root, 'checkout', '-q', '--orphan', 'old');
    git(root, 'rm', '-rq', '--cached', '.design-map/qa');
    git(root, 'commit', '-q', '-m', 'before adoption');
    git(root, 'checkout', '-q', '-f', '-b', 'adopt');
    git(root, 'checkout', 'main', '--', '.design-map/qa');
    commit(root);
    const res = verifyQa(root, { base: 'old' });
    assert.equal(res.status, 'satisfied');
    assert.match(res.notices[0], /no signer is trusted yet/);
  });

  it('needs no receipt when nothing signed is due', () => {
    const { root } = fixture();
    write(root, 'README.md', 'x\n');
    commit(root);
    assert.equal(verifyQa(root, { base: 'main', gh: true, runGh: () => assert.fail('no lookup needed') }).status, 'satisfied');
  });

  it('reads GitHub comments, and an outsider cannot block the gate', async () => {
    const { root, receipt } = await proven();
    const forged = { ...receipt, signature: 'AAAA' };
    const withComments = (...comments) => verifyQa(root, { base: 'main', gh: true, runGh: ([, path]) => {
      assert.match(path, new RegExp(`^repos/org/demo/commits/${receipt.payload.head_sha}/comments`));
      return JSON.stringify(comments.map(([r, association], id) => ({ id, body: typeof r === 'string' ? r : renderReceiptComment(r), author_association: association })));
    } });
    assert.equal(withComments(['LGTM', 'NONE'], [receipt, 'NONE']).status, 'satisfied', 'the signature is the authority');
    assert.equal(withComments([forged, 'NONE'], [`${RECEIPT_MARKER}\njunk`, 'NONE']).status, 'pending');
    assert.equal(withComments([forged, 'MEMBER']).status, 'blocked');
    const down = verifyQa(root, { base: 'main', gh: true, runGh: () => { throw new Error('HTTP 502'); } });
    assert.equal(down.status, 'pending');
    assert.match(down.notices.join(), /HTTP 502/);
  });
});

describe('publishing', () => {
  it('posts the receipt as a commit comment, after checking that the commit is on GitHub', async () => {
    const { root, signed } = fixture();
    const sha = touch(root);
    const calls = [];
    const runGh = (args, { input }) => {
      calls.push([args.at(-1), input]);
      return JSON.stringify({ html_url: 'https://example.invalid/c1' });
    };
    const res = await runQa(root, { base: 'main', lane: 'mac', ...signed, publish: true, runGh });
    assert.equal(res.receipts[0].url, 'https://example.invalid/c1');
    assert.deepEqual(calls.map(([path]) => path), [`repos/org/demo/commits/${sha}`, `repos/org/demo/commits/${sha}/comments`]);
    assert.ok(JSON.parse(calls[1][1]).body.startsWith(RECEIPT_MARKER));
    await rejects(runQa(root, { base: 'main', lane: 'mac', ...signed, publish: true, runGh: () => { throw new Error('HTTP 422'); } }), 'GITHUB_FAILED');
  });

  it('falls back to the REST API with a token when gh is absent', async () => {
    const server = spawn(process.execPath, ['-e', `
      const s = require('http').createServer((q, r) => { let b = ''; q.on('data', (c) => b += c); q.on('end', () =>
        r.end(JSON.stringify({ html_url: [q.method, q.url, q.headers.authorization, JSON.parse(b).body.length > 0].join(' ') }))); });
      s.listen(0, '127.0.0.1', () => console.log(s.address().port));`], { stdio: ['ignore', 'pipe', 'inherit'] });
    const saved = { url: process.env.GITHUB_API_URL, token: process.env.GH_TOKEN };
    try {
      const port = await new Promise((done) => { server.stdout.once('data', (d) => done(String(d).trim())); });
      process.env.GITHUB_API_URL = `http://127.0.0.1:${port}`;
      process.env.GH_TOKEN = 'test-token';
      const runGh = () => { throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }); };
      const receipt = { payload: { repo: 'org/demo', head_sha: 'a'.repeat(40), lane: 'mac', signer: 'host', verdicts: [] }, signature: 'x' };
      assert.equal(publishReceipt(receipt, { runGh }), `POST /repos/org/demo/commits/${'a'.repeat(40)}/comments Bearer test-token true`);
    } finally {
      server.kill();
      for (const [key, value] of [['GITHUB_API_URL', saved.url], ['GH_TOKEN', saved.token]]) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});

describe('coverage of a target commit', () => {
  // Each case starts from an empty cache.
  beforeEach(() => { process.env.HOME = temp('qa-home-'); });
  const release = { scope: 'release', authorizeLive: true, isTTY: true, prompt: yes };
  const ids = (list) => list.map((x) => x.id).sort();

  it('needs every offline scenario, plus the core live and manual ones for a release', async () => {
    const { root, signed } = fixture();
    assert.equal(checkCoverage(root, { scope: 'full' }).missing.length, 3);
    await runQa(root, { scope: 'full', ...signed });
    assert.deepEqual(checkCoverage(root, { scope: 'full' }).missing, []);
    assert.deepEqual(ids(checkCoverage(root, { scope: 'release' }).missing), ['alpha.live', 'alpha.manual']);
    await runQa(root, { ...release, ...signed });
    assert.deepEqual(checkCoverage(root, { scope: 'release' }).missing, []);
  });

  it('carries an ancestor receipt only while its scenario is unaffected', async () => {
    const { root, signed } = fixture();
    await runQa(root, { ...release, ...signed });
    write(root, 'README.md', 'docs\n');
    commit(root);
    assert.deepEqual(checkCoverage(root, { scope: 'release' }).missing, [], 'core alone does not make a receipt stale');
    assert.equal(checkCoverage(root, { scope: 'full', exact: true }).missing.length, 3);
    touch(root, 'alpha');
    const res = checkCoverage(root, { scope: 'release' });
    assert.deepEqual(ids(res.missing), ['alpha.ci', 'alpha.live', 'alpha.main', 'alpha.manual']);
    assert.match(res.missing[0].reason, /stale receipt .*touched:core\/alpha/);
    git(root, 'checkout', '-q', 'main');
    commit(root, 'sibling');
    git(root, 'checkout', '-q', '-b', 'side');
    await runQa(root, { scope: 'full', ...signed });
    git(root, 'checkout', '-q', 'topic');
    assert.equal(checkCoverage(root, { scope: 'release' }).missing.length, 4, 'a commit outside the history proves nothing');
  });

  it('lets the nearest commit decide, so an old pass cannot hide a new failure', async () => {
    const { root, signed } = fixture();
    await runQa(root, { scope: 'full', ...signed });
    write(root, 'README.md', 'docs\n');
    commit(root);
    process.env.QA_PLAN = JSON.stringify({ 'beta.main': { outcome: 'fail', observed: 'x' } });
    await runQa(root, { scope: 'full', lane: 'mac', ...signed, now: new Date('2026-01-01T00:00:00Z') });
    const res = checkCoverage(root, { scope: 'full' });
    assert.deepEqual(res.missing, []);
    assert.deepEqual(res.verdicts.map((v) => v.state), ['PASS', 'PASS', 'FAIL']);
  });

  it('reads comments across the history, and only warns when GitHub is down', async () => {
    const { root, signed } = fixture();
    const sha = git(root, 'rev-parse', 'HEAD');
    await runQa(root, { scope: 'full', ...signed });
    const receipts = readdirSync(receiptDir('demo', sha)).flatMap((f) => JSON.parse(readFileSync(join(receiptDir('demo', sha), f), 'utf8')));
    process.env.HOME = temp();
    const runGh = ([, path]) => {
      assert.match(path, /^repos\/org\/demo\/comments\?/);
      return JSON.stringify(receipts.map((r, id) => ({ id, body: renderReceiptComment(r), author_association: 'NONE' })));
    };
    assert.deepEqual(checkCoverage(root, { scope: 'full', gh: true, runGh }).missing, []);
    for (const r of receipts) storeReceipt('demo', r);
    const down = checkCoverage(root, { scope: 'full', gh: true, runGh: () => { throw new Error('offline'); } });
    assert.deepEqual([down.missing, down.warnings.length], [[], 1]);
  });
});

describe('reusable QA gate workflow', () => {
  const text = readFileSync(new URL('../.github/workflows/reusable-qa-gate.yml', import.meta.url), 'utf8');
  const proof = text.slice(text.indexOf('\n  qa-proof:'));

  it('never checks out pull request code in proof mode, nor interpolates into a script', () => {
    assert.doesNotMatch(proof, /actions\/checkout|qa-target.*checkout|setup_cmd|runs_on/);
    assert.match(proof, /permissions:\n {6}contents: read\n {4}steps:/);
    assert.doesNotMatch(text, /\$\{\{\s*secrets/);
    for (const block of text.split(/\n\s+run: /).slice(1)) assert.doesNotMatch(block.split(/\n\n? {6}- /)[0], /\$\{\{/);
  });

  it('gives a job its required name only in the mode that runs it', () => {
    assert.match(text, /name: \$\{\{ inputs\.mode == 'offline' && 'QA Offline' \|\| 'Offline tier not selected' \}\}\n {4}if: inputs\.mode != 'proof'/);
    assert.match(text, /name: \$\{\{ inputs\.mode == 'proof' && 'QA Proof' \|\| 'Proof tier not selected' \}\}\n {4}if: inputs\.mode == 'proof'/);
    assert.match(text, /design_map_ref:\n.*\n\s+type: string\n\s+required: true/);
  });
});
