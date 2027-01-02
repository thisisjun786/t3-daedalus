import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// Everything here drives the shipped entry points as child processes. Nothing is imported from src/, so a broken
// argument parser, exit code, symlink or default path fails these tests even when the engine functions are fine.

const REPO = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(REPO, 'bin/daedalus.mjs');
const SHIM = join(REPO, 'bin/design-map.mjs');
const VERSION = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
const SKILL_COUNT = 46;
const ULTRA = ['fwu', 'fuu', 'fgu', 'fcu'];

const temps = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function temp(name) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `daedalus-e2e-${name}-`)));
  temps.push(dir);
  return dir;
}

/** A clean environment: no user Git config, no GitHub token, no inherited state, and its own home. */
const envFor = (home) => ({
  HOME: home,
  PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
  TMPDIR: tmpdir(),
  LC_ALL: 'C',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
});

function exec(cmd, args, { cwd, env }) {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => { out[name] += text; });
    child.once('error', fail);
    child.once('close', (status) => done({ status, ...out }));
  });
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, data) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`);
};
const edit = (path, change) => {
  const data = readJson(path);
  change(data);
  write(path, data);
};
const matchAll = (text, patterns) => {
  for (const pattern of patterns) assert.match(text, pattern);
};

// ---------------------------------------------------------------------------
// A real product in a real repository
// ---------------------------------------------------------------------------

const MAP = '.design-map/map.json';
const CONFIG = '.design-map/qa/config.json';
const FEATURE = '.design-map/qa/features/cart.json';
const CART = 'src/cart.mjs';

/** The shipped command. It names the engine that did the work, and one of its commands is a known gap. */
const PRODUCT = `const [command, ...args] = process.argv.slice(2);
if (command === 'refund') {
  console.error('refund is not supported');
  process.exit(3);
}
const total = args.map(Number).reduce((a, b) => a + b, 0);
console.log(JSON.stringify({ result: total, engine: 'pricing' }));
`;

/** Runs the product once per scenario and reports only what it saw. */
const RUNNER = `import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const { scenarios } = JSON.parse(readFileSync(0, 'utf8'));
for (const { id, input } of scenarios) {
  const run = spawnSync(process.execPath, input.args, { encoding: 'utf8' });
  const seen = run.status === 0 ? JSON.parse(run.stdout) : {};
  console.log(JSON.stringify({
    id, outcome: run.status === 0 && seen.result === input.want ? 'pass' : 'fail', exit: run.status,
    observed: (run.stdout + run.stderr).trim(), engines_observed: seen.engine ? [seen.engine] : [],
  }));
}
`;

const scenario = (id, overrides = {}) => ({
  id, title: `Title ${id}`, cards: ['core/bootstrap-guard'], entry: 'cli', tier: 'offline', lane: 'ci', core: false,
  input: { args: [CART, 'total', '2', '3'], want: 5 }, expect: 'Prints the total 5', ...overrides,
});
const SCENARIOS = [
  scenario('cart.total', { core: true, requires_engines: ['pricing'] }),
  scenario('cart.sync', { lane: 'signed-lane' }),
  scenario('catalog.list', { cards: ['core/catalog'], input: { args: ['src/catalog.mjs'], want: 1 } }),
];
const GAP = scenario('cart.refund', {
  input: { args: [CART, 'refund'], want: 0 },
  gap: { owner: '#12', expected_failure: { error: 'refund is not supported', exit: 3 } },
});

/** Scaffold a repository through the CLI, as a new user would, then adopt QA with one signer. */
async function adoptedRepo({ scenarios, signedLanes }) {
  const root = temp('repo');
  const home = temp('home');
  const env = envFor(home);
  const fx = {
    root, home,
    path: (file) => join(root, file),
    cli: (...args) => exec(process.execPath, [BIN, ...args], { cwd: root, env }),
    async git(...args) {
      const res = await exec('git', args, { cwd: root, env });
      assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
      return res.stdout.trim();
    },
    async commit(message = 'change') {
      await fx.git('add', '-A');
      await fx.git('commit', '-q', '-m', message);
      return fx.git('rev-parse', 'HEAD');
    },
    /** Run a command that must exit with `status`, and return its output. */
    async expect(status, ...args) {
      const res = await fx.cli(...args);
      assert.equal(res.status, status, `daedalus ${args.join(' ')}\n${res.stdout}${res.stderr}`);
      return res.stdout + res.stderr;
    },
    async json(status, ...args) {
      const res = await fx.cli(...args, '--json');
      assert.equal(res.status, status, `daedalus ${args.join(' ')}\n${res.stdout}${res.stderr}`);
      return JSON.parse(res.stdout);
    },
  };
  await fx.git('init', '-q', '-b', 'main');
  write(fx.path('package.json'), { name: 'shop', version: '1.0.0', private: true });
  write(fx.path(CART), PRODUCT);
  write(fx.path('src/catalog.mjs'), "console.log(JSON.stringify({ result: 1, engine: 'catalog' }));\n");
  write(fx.path('qa/runner.mjs'), RUNNER);

  matchAll(await fx.expect(0, 'init', '--name', 'Shop', '--repo', 'org/shop'), [/Initialized \.design-map\/ for "shop" \(workspace: npm\)/]);
  matchAll(await fx.expect(0, 'check'), [/^\[Shop\] OK · modules 1 · mechanisms 1/]);
  edit(fx.path(MAP), (map) => {
    const [card] = map.items;
    card.live_paths = [CART];
    map.items.push({ ...card, id: 'core/catalog', title: 'Catalog', live_paths: ['src/catalog.mjs'] });
  });

  matchAll(await fx.expect(0, 'qa', 'init', '--with-ci'), [/Initialized the QA contract/, /qa-offline\.yml/, /qa-proof\.yml/]);
  edit(fx.path(CONFIG), (config) => {
    const runner = ['node', 'qa/runner.mjs'];
    config.lanes = { ci: { proof: 'ci', runner, timeout_s: 30 }, 'signed-lane': { proof: 'signed', runner, timeout_s: 30 } };
  });
  write(fx.path(FEATURE), { name: 'Cart', reach: ['cart total'], scenarios });

  const created = await fx.cli('qa', 'init', '--signer', 'test-bot');
  assert.equal(created.status, 0, created.stderr);
  fx.signer = JSON.parse(created.stdout);
  fx.key = join(home, '.config/daedalus/qa-keys/shop-test-bot.pem');
  assert.ok(created.stderr.includes(fx.key));
  edit(fx.path(CONFIG), (config) => config.signers.push({ ...fx.signer, lanes: signedLanes }));
  fx.base = await fx.commit('adopt design map and qa');
  return fx;
}

const states = (run) => Object.fromEntries(run.results.map((r) => [r.id, r.state]));
const reasonOf = (run, id) => run.results.find((r) => r.id === id).reason;

// ---------------------------------------------------------------------------
// Installed skills
// ---------------------------------------------------------------------------

const MARKER = '.daedalus-managed';
const SKILLS = ['doors', 'primitives'].flatMap((group) =>
  readdirSync(join(REPO, 'skills', group), { withFileTypes: true }).filter((e) => e.isDirectory())
    .map((e) => ({ group, name: e.name, dir: join(REPO, 'skills', group, e.name) })));

/** Every file under a directory with its content hash. */
function tree(dir) {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name)).sort()
    .map((file) => [file.slice(dir.length), createHash('sha256').update(readFileSync(file)).digest('hex')]));
}

describe('shipped entry points', { concurrency: true }, () => {
  it('install.sh --with-cli installs every skill and working commands without touching user skills', async () => {
    const home = temp('install');
    const env = { ...envFor(home), DAEDALUS_BIN_DIR: join(home, '.local/bin') };
    const shared = join(home, '.agents/skills');
    const custom = '---\nname: my-custom-skill\n---\n\nMine: caf\u00e9 \u2603, trailing spaces  \n\n';
    write(join(shared, 'my-custom-skill/SKILL.md'), custom);
    write(join(shared, 'fw/references/removed-upstream.md'), 'stale');

    const install = (...args) => exec('bash', [join(REPO, 'install.sh'), ...args], { cwd: home, env });
    const res = await install('--with-cli');
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`Installed ${SKILL_COUNT} skills across 4 runtimes`));

    const source = Object.fromEntries(SKILLS.map(({ name, dir }) => [name, tree(dir)]));
    for (const runtime of ['.claude/skills', '.codex/skills', '.agents/skills', '.gemini/config/skills']) {
      const dir = join(home, runtime);
      const found = readdirSync(dir).filter((name) => name !== 'my-custom-skill').sort();
      assert.deepEqual(found, Object.keys(source).sort(), runtime);
      assert.equal(found.length, SKILL_COUNT, runtime);
      for (const name of found) {
        const { [`/${MARKER}`]: marker, ...files } = tree(join(dir, name));
        assert.ok(marker, `${runtime}/${name} is stamped`);
        assert.deepEqual(files, source[name], `${runtime}/${name}`);
      }
    }
    assert.equal(readFileSync(join(shared, 'my-custom-skill/SKILL.md'), 'utf8'), custom);

    const commands = ['daedalus', 'ddl', 'design-map'];
    for (const command of commands) {
      const version = await exec(join(env.DAEDALUS_BIN_DIR, command), ['--version'], { cwd: home, env });
      assert.deepEqual([version.status, version.stdout.trim()], [0, VERSION], `${command}: ${version.stderr}`);
      const help = await exec(join(env.DAEDALUS_BIN_DIR, command), ['--help'], { cwd: home, env });
      assert.equal(help.status, 0, help.stderr);
      assert.ok(help.stdout.startsWith(`${command} v${VERSION}`), 'help names the command the user typed');
    }

    assert.equal((await install('--uninstall', '--with-cli')).status, 0);
    assert.deepEqual(readdirSync(shared), ['my-custom-skill']);
    assert.deepEqual(readdirSync(env.DAEDALUS_BIN_DIR), []);
    assert.equal((await install('--bogus')).status, 1);
  });

  it('install.sh deletes only directories it can prove it installed, and --dry-run reports the same decisions', async () => {
    const home = temp('provenance');
    const env = envFor(home);
    const shared = join(home, '.agents/skills');
    const at = (name, file = 'SKILL.md') => join(shared, name, file);
    const install = async (...args) => {
      const res = await exec('bash', [join(REPO, 'install.sh'), ...args], { cwd: home, env });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout;
    };
    const has = (out, line) => assert.ok(out.split('\n').includes(line), `missing "${line}"`);

    const mine = ['review', 'spec', 'translator'];
    for (const name of mine) write(at(name), `my own ${name}`);
    write(at('cook-mode'), 'managed legacy');
    write(at('cook-mode', MARKER), 'cook-mode\n');
    // A user who copied a managed skill and renamed it owns the copy, although the marker came along.
    write(at('good-cop-bad-cop'), 'my fork of fc');
    write(at('good-cop-bad-cop', MARKER), 'fc\n');
    // The installer never creates links, so a link is the user's even when it leads to a managed directory.
    symlinkSync(join(shared, 'cook-mode'), join(shared, 't3-neon-swarm'));
    // Releases before the marker left unstamped copies, which a normal install upgrades in place.
    write(at('fw'), 'older release');
    write(at('fw', 'references/removed-upstream.md'), 'stale');

    const before = tree(home);
    const kept = [...mine, 'good-cop-bad-cop', 't3-neon-swarm'];
    const planned = await install('--dry-run');
    assert.deepEqual(tree(home), before, 'a dry run changes nothing');
    has(planned, `[dry-run] rm -rf ${join(shared, 'cook-mode')}`);
    const done = await install();
    has(done, `Cleaned legacy ${join(shared, 'cook-mode')}`);
    for (const out of [planned, done]) {
      for (const name of kept) has(out, `Skipped unmanaged legacy name ${join(shared, name)} (not installed by Daedalus)`);
    }
    for (const name of mine) assert.equal(readFileSync(at(name), 'utf8'), `my own ${name}`);
    assert.equal(readFileSync(at('good-cop-bad-cop'), 'utf8'), 'my fork of fc');
    assert.ok(lstatSync(join(shared, 't3-neon-swarm')).isSymbolicLink());
    assert.ok(!existsSync(join(shared, 'cook-mode')));
    assert.ok(existsSync(at('fw', MARKER)));
    assert.ok(!existsSync(at('fw', 'references/removed-upstream.md')));
    assert.deepEqual(readFileSync(at('fw')), readFileSync(join(REPO, 'skills/doors/fw/SKILL.md')));

    // Uninstall: an unstamped copy of this release goes, and a user's own skill under a shipped name stays.
    rmSync(at('fw', MARKER));
    rmSync(join(shared, 'tdd'), { recursive: true });
    write(at('tdd'), 'my own tdd');
    rmSync(join(shared, 'why'), { recursive: true });
    symlinkSync(join(shared, 'review'), join(shared, 'why'));
    // A user's own directory that only links to the same manifest.
    rmSync(join(shared, 'teach'), { recursive: true });
    write(at('teach', 'notes.md'), 'my notes');
    symlinkSync(join(REPO, 'skills/primitives/teach/SKILL.md'), at('teach'));
    const installed = tree(home);
    const plan = await install('--uninstall', '--dry-run');
    assert.deepEqual(tree(home), installed, 'a dry run changes nothing');
    has(plan, `[dry-run] rm -rf ${join(shared, 'fw')}`);
    const removed = await install('--uninstall');
    for (const out of [plan, removed]) {
      for (const name of ['tdd', 'teach', 'why']) has(out, `Skipped unmanaged ${join(shared, name)} (not installed by Daedalus)`);
    }
    assert.deepEqual(readdirSync(shared).sort(), [...kept, 'tdd', 'teach', 'why'].sort());
    assert.equal(readFileSync(at('tdd'), 'utf8'), 'my own tdd');
    assert.deepEqual(readdirSync(join(home, '.codex/skills')), []);
    assert.deepEqual(SKILLS.filter(({ dir }) => existsSync(join(dir, MARKER))), [], 'the source tree is never stamped');
  });

  it('refuses a value on any switch instead of turning it on, and leaves the user files alone', async () => {
    const root = temp('switches');
    const env = envFor(temp('home'));
    const cli = (...args) => exec(process.execPath, [BIN, ...args], { cwd: root, env });
    assert.equal((await cli('init', '--name', 'Shop', '--workspace', 'none')).status, 0);
    write(join(root, '.design-map/POLICY.md'), 'my own policy');
    const before = tree(root);
    const cases = [
      ['force', 'init', '--force=false'], ['force', 'init', '--force=true'], ['force', 'init', '--force='],
      ['force', 'init', '--force', 'false'], ['check-doc', 'check', '--check-doc=false'],
      ['list', 'brief', '--list=false'], ['agent', 'brief', 'core/bootstrap-guard', '--agent=false'],
      ['issue', 'brief', 'core/bootstrap-guard', '--issue=false'],
      ['dry-run', 'issue', 'open', 'core/bootstrap-guard', '--dry-run=false'], ['write-doc', 'build', '--write-doc=false'],
      ['final', 'goal', 'check', '--final=false'], ['gh', 'goal', 'next', '--gh=false'],
      ['allow-stale-head', 'goal', 'init', '--allow-stale-head=false'], ['allow-stale-head', 'goal', 'init', '--allow-stale-head=true'],
      ['json', 'goal', 'next', '--json=false'],
      ['no-gh', 'goal', 'audit', 'open', '--no-gh=false'], ['public', 'goal', 'audit', 'packet', '--public=false'],
      ['help', 'init', '--help=false'], ['version', '--version=false'],
    ];
    await Promise.all(cases.map(async ([name, ...args]) => {
      const res = await cli(...args);
      assert.deepEqual([res.status, res.stderr.trim()], [1, `Option --${name} takes no value`], args.join(' '));
    }));
    assert.equal((await cli('qa', 'init', '--with-ci', '--force=false')).status, 1);
    assert.deepEqual(tree(root), before);
    assert.match((await cli('init', '--name=Shop', '--force')).stdout, /overwritten: .*POLICY\.md/);
  });

  it('scaffolds, checks and builds a repository, and creates a private signing key outside git', async () => {
    const fx = await adoptedRepo({ scenarios: [...SCENARIOS, GAP], signedLanes: ['signed-lane'] });
    const shim = await exec(process.execPath, [SHIM, 'check', '--dir', fx.root], { cwd: fx.home, env: envFor(fx.home) });
    assert.equal(shim.status, 0, shim.stderr);
    assert.match(shim.stdout, /^\[Shop\] OK .* qa features 1 · qa scenarios 4/);

    const out = join(fx.home, 'site');
    matchAll(await fx.expect(0, 'build', '--out', out, '--write-doc'), [/Built viewer \(2 items · 1 decisions\)/]);
    assert.ok(existsSync(join(out, 'index.html')));
    assert.ok(readFileSync(join(out, 'bundle.json'), 'utf8').includes('core/catalog'));
    matchAll(await fx.expect(0, 'check', '--check-doc'), [/doc synced/]);
    edit(fx.path(MAP), (map) => { map.items[1].title = 'Renamed'; });
    await fx.expect(1, 'check', '--check-doc');
    edit(fx.path(MAP), (map) => { map.items[1].live_paths = ['src/gone.mjs']; });
    assert.match(await fx.expect(1, 'check'), /src\/gone\.mjs/);

    // The workflows follow the lanes the contract declares, and --force is the only way to rewrite them.
    const offline = fx.path('.github/workflows/qa-offline.yml');
    assert.match(readFileSync(offline, 'utf8'), /lane: 'offline'/);
    await fx.git('checkout', '-q', '--', MAP);
    assert.match(await fx.expect(0, 'qa', 'init', '--with-ci'), /skipped .*qa-offline\.yml/);
    assert.match(await fx.expect(0, 'qa', 'init', '--with-ci', '--force'), /overwritten: .*qa-offline\.yml/);
    assert.match(readFileSync(offline, 'utf8'), /lane: 'ci'/);

    assert.equal(statSync(fx.key).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(fx.key)).mode & 0o777, 0o700);
    const pem = readFileSync(fx.key, 'utf8');
    const derived = createPublicKey(createPrivateKey(pem));
    assert.equal(derived.asymmetricKeyType, 'ed25519');
    assert.equal(derived.export({ type: 'spki', format: 'der' }).toString('base64'), fx.signer.public_key);
    assert.deepEqual(fx.signer.lanes, ['signed-lane'], 'a new signer covers the signed lanes only');
    assert.match(await fx.expect(1, 'qa', 'init', '--signer', 'test-bot'), /Refusing to overwrite/);
    assert.equal(readFileSync(fx.key, 'utf8'), pem);
  });

  it('selects, runs and classifies the scenarios a change makes due', async () => {
    const fx = await adoptedRepo({ scenarios: [...SCENARIOS, GAP], signedLanes: ['signed-lane'] });
    matchAll(await fx.expect(0, 'qa', 'matrix'), [/`cart\.refund` .*#12: error "refund is not supported", exit 3/, /4 scenarios · 1 open gaps/]);

    await fx.git('checkout', '-q', '-b', 'topic');
    const changed = `${PRODUCT}// Faster totals.\n`;
    write(fx.path(CART), changed);
    const head = await fx.commit('speed up totals');
    const due = await fx.json(0, 'qa', 'due', '--base', 'main', '--head', 'HEAD');
    assert.deepEqual([due.base, due.head, due.full, due.touched_cards], [fx.base, head, false, ['core/bootstrap-guard']]);
    assert.deepEqual(due.due.map((s) => s.id), ['cart.total', 'cart.sync', 'cart.refund'], 'the untouched catalog card is not due');

    const run = ['qa', 'run', '--lane', 'ci', '--base', 'main'];
    const clean = await fx.json(0, ...run);
    assert.deepEqual(states(clean), { 'cart.total': 'PASS', 'cart.refund': 'GAP' });
    assert.deepEqual(clean.results[0].engines_observed, ['pricing']);

    // The same contract against broken or improved products. Only the code under test changes.
    const against = async (from, to) => {
      assert.ok(changed.includes(from));
      write(fx.path(CART), changed.replace(from, to));
      const res = await fx.json(1, ...run);
      write(fx.path(CART), changed);
      return res;
    };
    const otherFailure = await against('refund is not supported', 'database is locked');
    assert.deepEqual(states(otherFailure), { 'cart.total': 'PASS', 'cart.refund': 'FAIL' });
    assert.match(reasonOf(otherFailure, 'cart.refund'), /differs from the expected_failure/);
    assert.equal(states(await against('process.exit(3)', 'process.exit(4)'))['cart.refund'], 'FAIL', 'the exit code counts too');

    const fallback = await against("engine: 'pricing'", "engine: 'fallback'");
    assert.deepEqual([states(fallback)['cart.total'], reasonOf(fallback, 'cart.total')], ['FAIL', 'required engine not observed: pricing']);
    assert.equal(states(await against('a + b', 'a * b'))['cart.total'], 'FAIL');

    const fixed = await against("console.error('refund is not supported');\n  process.exit(3);", "console.log('{\"result\":0}');\n  process.exit(0);");
    assert.deepEqual([fixed.ok, states(fixed)['cart.refund'], fixed.failures], [false, 'CLOSED', ['cart.refund']]);
    assert.match(reasonOf(fixed, 'cart.refund'), /Delete it from the scenario/);

    // Dropping a scenario along with the change is a contract regression, not a way to go green.
    edit(fx.path(FEATURE), (feature) => { feature.scenarios = feature.scenarios.filter((s) => s.id !== 'cart.total'); });
    await fx.commit('drop a scenario');
    const weakened = await fx.json(1, 'qa', 'due', '--base', 'main');
    assert.deepEqual(weakened.regressions.map((r) => r.rule), ['scenario-removed']);
  });

  it('accepts only receipts signed for this commit by a signer the base trusts', async () => {
    const fx = await adoptedRepo({ scenarios: [...SCENARIOS, GAP], signedLanes: ['signed-lane'] });
    await fx.git('checkout', '-q', '-b', 'topic');
    write(fx.path(CART), `${PRODUCT}// Faster totals.\n`);
    const head = await fx.commit('speed up totals');
    const verify = ['qa', 'verify', '--base', fx.base, '--head', head];
    const pending = await fx.json(2, ...verify);
    assert.deepEqual([pending.status, pending.missing.map((s) => s.id)], ['pending', ['cart.sync']]);

    write(fx.path('scratch.txt'), 'uncommitted');
    const sign = ['qa', 'run', '--lane', 'signed-lane', '--base', 'main', '--sign'];
    assert.match(await fx.expect(1, ...sign, 'test-bot'), /Refusing to sign with uncommitted changes/);
    rmSync(fx.path('scratch.txt'));
    const signed = await fx.json(0, ...sign, 'test-bot');
    assert.deepEqual(states(signed), { 'cart.sync': 'PASS' });
    const [{ path }] = signed.receipts;
    assert.ok(path.startsWith(join(fx.home, '.local/share/t3-workflow/qa/shop', head)), path);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const ok = await fx.json(0, ...verify);
    assert.deepEqual([ok.status, ok.satisfied], ['satisfied', [{ id: 'cart.sync', lane: 'signed-lane', state: 'PASS', signer: 'test-bot' }]]);

    // Each forgery starts from the genuine receipt, so nothing but the forged part can be the reason it is refused.
    const [genuine] = readJson(path);
    const refused = async (change, reason) => {
      const receipt = structuredClone(genuine);
      change(receipt);
      const dir = temp('receipts');
      write(join(dir, 'receipt.json'), receipt);
      const res = await fx.json(1, ...verify, '--receipts', dir);
      assert.deepEqual([res.status, res.satisfied.length, res.missing.length], ['blocked', 0, 1]);
      assert.match(res.rejected[0].reason, reason);
    };
    await refused((r) => { r.payload.verdicts[0].engines_observed = ['pricing']; }, /signature does not verify/);
    await refused((r) => { r.payload.ran_at = new Date(Date.parse(r.payload.ran_at) - 1000).toISOString(); }, /signature does not verify/);
    await refused((r) => { r.signature = Buffer.alloc(64, 7).toString('base64'); }, /signature does not verify/);
    await refused((r) => { r.payload.signer = 'someone-else'; }, /signer is not in the trusted config/);
    await refused((r) => { r.payload.note = 'trust me'; }, /unknown keys/);

    // A genuine failure is signed too, and a signature does not make it acceptable.
    write(fx.path(CART), PRODUCT.replace('a + b', 'a - b'));
    const broken = await fx.commit('break totals');
    assert.deepEqual(states(await fx.json(1, ...sign, 'test-bot')), { 'cart.sync': 'FAIL' });
    const blocked = await fx.json(1, 'qa', 'verify', '--base', fx.base, '--head', broken);
    assert.match(blocked.blocking[0].reason, /FAIL in the latest receipt/);

    // The old receipt says nothing about the new head.
    const stale = await fx.json(2, 'qa', 'verify', '--base', fx.base, '--head', broken, '--receipts', dirname(path));
    assert.match(stale.rejected[0].reason, /not for the head commit/);
  });

  it('refuses a signer that the pull request itself adds', async () => {
    const fx = await adoptedRepo({ scenarios: SCENARIOS, signedLanes: ['signed-lane'] });
    await fx.git('checkout', '-q', '-b', 'topic');
    const created = await fx.cli('qa', 'init', '--signer', 'intruder');
    assert.equal(created.status, 0, created.stderr);
    edit(fx.path(CONFIG), (config) => config.signers.push(JSON.parse(created.stdout)));
    write(fx.path(CART), `${PRODUCT}// Change.\n`);
    const head = await fx.commit('add my own signer');
    await fx.expect(0, 'qa', 'run', '--lane', 'signed-lane', '--base', 'main', '--sign', 'intruder');
    const res = await fx.json(1, 'qa', 'verify', '--base', fx.base, '--head', head);
    assert.deepEqual([res.status, res.satisfied, res.missing.map((s) => s.id)], ['blocked', [], ['cart.sync']]);
    assert.match(res.rejected[0].reason, /signer is not in the trusted config/);

    await fx.expect(0, 'qa', 'run', '--lane', 'signed-lane', '--base', 'main', '--sign', 'test-bot');
    assert.equal((await fx.json(0, 'qa', 'verify', '--base', fx.base, '--head', head)).satisfied[0].signer, 'test-bot');
  });

  it('drives a goal from ledger to briefs, drift audit and a final check backed by fresh receipts', async () => {
    const fx = await adoptedRepo({ scenarios: SCENARIOS, signedLanes: ['ci', 'signed-lane'] });
    await fx.expect(0, 'goal', 'init', '--milestone', 'first-release');
    const ledger = join(fx.home, '.local/share/t3-workflow/goals/shop.json');
    assert.match(await fx.expect(1, 'goal', 'check'), /not classified yet/);
    const track = (id, playbook, overrides = {}) => ({ id, door: 'fg', playbook, ...overrides });
    edit(ledger, (goal) => {
      goal.tracks = [
        track('READ', 'investigation', { door: 'fc' }), track('FEAT', 'feature'), track('PERF', 'perf-issue'), track('BUG', 'bug-fix'),
        track('HARD', 'feature', { harden: true, after: ['FEAT'] }),
      ];
      goal.cards = goal.cards.map(({ id }, i) => ({ id, do: i ? ['BUG', 'HARD'] : ['READ', 'FEAT', 'PERF'] }));
      goal.gates = [{ id: 'G1', text: 'Totals are right', tracks: ['FEAT'], proof: null }];
    });
    assert.match(await fx.expect(0, 'goal', 'check'), /goal OK · milestone first-release · cards 2/);
    const next = await fx.json(0, 'goal', 'next');
    assert.deepEqual(next.ready.map((t) => [t.id, t.door]), [['READ', 'fc'], ['FEAT', 'fg'], ['PERF', 'fg'], ['BUG', 'fg']]);
    assert.deepEqual(next.blocked, [{ id: 'HARD', reasons: ['waiting on FEAT'] }]);

    const shapes = {
      READ: ['read-only blind', ['fc']],
      FEAT: ['execution-floor + cook', ['fg', 'cook', 'devkit']],
      PERF: ['execution-floor + perf', ['fg', 'devkit', 'benchmark-checklist']],
      BUG: ['execution-floor', ['fg', 'devkit']],
      HARD: ['execution-floor + harden', ['fg', 'harden', 'devkit', 'benchmark-checklist']],
    };
    await Promise.all(Object.entries(shapes).map(async ([id, [profile, skills]]) => {
      const brief = await fx.expect(0, 'goal', 'brief', id);
      const [routing] = brief.split('\n# Track ');
      const door = routing.split('\n')[0];
      assert.match(door, /^Door \/ Playbook: invoke /, id);
      assert.ok(routing.includes(`\nDispatch profile: ${profile}\n`), id);
      const named = ['fc', 'fg', 'cook', 'harden', 'devkit', 'benchmark-checklist']
        .filter((skill) => new RegExp(`(?<![\\w-])${skill}(?![\\w-])`).test(door));
      assert.deepEqual(named.sort(), [...skills].sort(), id);
      for (const skill of named) assert.ok(SKILLS.some((s) => s.name === skill), `${id} names a shipped skill`);
      assert.equal(/Co-ship rule/.test(brief), id !== 'READ', id);
    }));

    // The audit refuses to start from an untested commit.
    assert.match(await fx.expect(1, 'goal', 'audit', 'open', '--no-gh'), /Missing full-suite offline QA receipts/);
    const signFull = ['qa', 'run', '--scope', 'full', '--sign', 'test-bot'];
    await fx.expect(0, ...signFull);
    await fx.expect(0, 'goal', 'audit', 'open', '--no-gh', '--max', '10');
    const inbox = temp('audit');
    let serial = 0;
    const record = async (receipt) => {
      const path = join(inbox, `${++serial}.json`);
      write(path, { task_id: `task-${serial}`, sha: fx.base, ...receipt });
      return fx.expect(0, 'goal', 'audit', 'record', path);
    };
    const kinds = [];
    for (let guard = 0; guard < 8; guard++) {
      const wave = await fx.json(0, 'goal', 'audit', 'next');
      if (wave.action === 'stop') break;
      if (wave.action === 'adjudicate') {
        kinds.push('adjudicate');
        await record({
          type: 'adjudication', wave: wave.wave,
          verdicts: wave.pending.map((c) => ({
            candidates: [c.id], status: 'confirmed', bucket: 'unmet-or-defect', core: true, root_cause: 'rounding',
            requirement: 'core/bootstrap-guard.done_when[0]', recheck: 'Reproduced with cart total',
          })),
        });
        continue;
      }
      kinds.push(wave.seats.map((s) => s.lens).sort().join());
      for (const seat of wave.seats) {
        assert.ok(seat.brief.includes(fx.base), 'every seat audits the pinned commit');
        await record({
          type: 'pass', wave: wave.wave, seat: seat.seat, model: `${seat.target.providerInstanceId}/${seat.target.model}`,
          coverage: (seat.scope.length ? seat.scope : ['journey:first-total']).map((ref) => ({ ref, cite: `${CART}:1`, checked: 'Read it' })),
          findings: seat.seat === 'O-L1' && wave.wave === 1
            ? [{ ref: 'core/bootstrap-guard', location: `${CART}:6`, title: 'Totals drift', expected: '0.3', observed: '0.30000000000000004' }]
            : [],
        });
      }
    }
    assert.deepEqual(kinds, ['L1,L2,L3,L4', 'adjudicate', 'L1,L2,L3,L4', 'Z']);
    const packet = await fx.json(0, 'goal', 'audit', 'packet');
    assert.deepEqual(packet.fix_now.map((f) => [f.id, f.title]), [['D01', 'Totals drift']]);
    matchAll(await fx.expect(0, 'goal', 'audit', 'packet'), [/distinct task_ids 9 .* converged/, /## 1\. Fix now \(1\)/]);

    // Finish the milestone. The card files change, so the receipts signed above no longer cover them.
    edit(fx.path(MAP), (map) => {
      for (const card of map.items) {
        Object.assign(card, { status: 'verified', proof: { commit: fx.base, checked_at: '2026-05-01', evidence: 'qa run passed' } });
      }
    });
    await fx.commit('verify cards');
    edit(ledger, (goal) => {
      for (const t of goal.tracks) t.merged = true;
      goal.gates[0].proof = fx.base;
    });
    const final = ['goal', 'check', '--final'];
    assert.match(await fx.expect(1, ...final), /"cart\.total" \[ci\] has only a stale receipt/);
    await fx.expect(0, ...signFull);
    assert.match(await fx.expect(0, ...final), /goal FINAL OK · .*cards 2 \(done 2\/2.*gates proven 1\/1/);

    write(fx.path('NOTES.md'), 'Docs only.\n');
    await fx.commit('docs');
    assert.match(await fx.expect(0, ...final), /FINAL OK/, 'a receipt from an ancestor still covers untouched scenarios');

    write(fx.path(CART), `${PRODUCT}// Changed after the proof.\n`);
    await fx.commit('touch the cart');
    const stale = await fx.expect(1, ...final);
    matchAll(stale, [/"cart\.total" .*stale receipt .*touched:core\/bootstrap-guard/, /"cart\.sync" .*stale receipt/]);
    assert.doesNotMatch(stale, /catalog\.list/);
    await fx.expect(0, ...signFull);
    await fx.expect(0, ...final);
    assert.match(await fx.expect(1, 'goal', 'check', '--fnal'), /Unknown option --fnal/);
    assert.equal(await fx.git('status', '--porcelain'), '', 'ledger, audit and receipts never touch the repository');
  });
});

describe('goal milestones across a moving default branch', () => {
  it('refuses a stale checkout, backs up on --force, and archives a drifted ledger before the next milestone', async () => {
    const fx = await adoptedRepo({ scenarios: SCENARIOS, signedLanes: ['signed-lane'] });
    const origin = temp('origin');
    await fx.git('init', '-q', '--bare', '-b', 'main', origin);
    await fx.git('remote', 'add', 'origin', origin);
    write(fx.path('NOTES.md'), 'Landed by someone else.\n');
    const tip = await fx.commit('remote work');
    await fx.git('push', '-q', '-u', 'origin', 'main');
    await fx.git('reset', '-q', '--hard', fx.base);
    // The guard must work from the last fetch alone.
    await fx.git('remote', 'set-url', 'origin', join(origin, 'gone'));

    const goals = join(fx.home, '.local/share/t3-workflow/goals');
    const ledger = join(goals, 'shop.json');
    const archive = join(goals, 'archive');
    const init = ['goal', 'init', '--milestone', 'first-release'];
    matchAll(await fx.expect(1, ...init), [/^Local HEAD \(\w+\) is 1 commit\(s\) behind origin\/main \(\w+\)\. Run `git pull --ff-only` first or pass --allow-stale-head\.$/m]);
    assert.equal(existsSync(ledger), false);
    matchAll(await fx.expect(0, ...init, '--allow-stale-head'), [/^Seeded 2 cards/m, /^warning: Local HEAD/m]);
    edit(ledger, (goal) => {
      goal.tracks = [{ id: 'T1', door: 'fg', playbook: 'feature' }];
      for (const card of goal.cards) card.do = ['T1'];
    });
    for (const sub of ['check', 'next']) {
      const res = await fx.cli('goal', sub);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stderr, /^warning: Local HEAD .* behind origin\/main/m);
    }
    matchAll(await fx.expect(1, 'goal', 'check', '--final'), [/^warning: Local HEAD .* behind/m, /final: HEAD \(\w+\) is not refs\/remotes\/origin\/main/]);
    assert.match(await fx.expect(1, 'goal', 'init', '--milestone', 'nope', '--force'), /warning: Local HEAD[\s\S]*Unknown milestone/);

    await fx.git('merge', '-q', '--ff-only', 'origin/main');
    const old = readFileSync(ledger, 'utf8');
    const forced = await fx.expect(0, ...init, '--force');
    assert.doesNotMatch(forced, /Local HEAD/);
    const backup = forced.match(/^ {2}backup: (.+)$/m)[1];
    assert.ok(backup.startsWith(join(archive, 'shop-first-release-')) && backup.endsWith('-pre-force.json'), backup);
    assert.equal(readFileSync(backup, 'utf8'), old);
    assert.equal(readJson(ledger).base, tip);

    edit(ledger, (goal) => {
      goal.tracks = [{ id: 'T1', door: 'fg', playbook: 'feature' }];
      for (const card of goal.cards) card.do = ['T1'];
    });
    await fx.expect(0, 'goal', 'check');

    // A recorded rename keeps the ledger valid at its original base. An unrecorded one is drift.
    edit(fx.path(FEATURE), (feature) => {
      for (const s of feature.scenarios) s.cards = s.cards.map((id) => (id === 'core/catalog' ? 'core/listing' : id));
    });
    edit(fx.path(MAP), (map) => { Object.assign(map.items[1], { id: 'core/listing', renamed_from: 'core/catalog' }); });
    assert.match(await fx.expect(1, 'goal', 'check'), /"core\/listing" joined .*add was: "core\/catalog"/);
    edit(ledger, (goal) => { Object.assign(goal.cards[1], { id: 'core/listing', was: 'core/catalog' }); });
    assert.match(await fx.expect(1, 'goal', 'check'), /needs a "changed" entry/);
    edit(fx.path('.design-map/decisions.json'), (d) => {
      d.entries.push({ id: 'rename-catalog', kind: 'changed', date: '2026-05-01', title: 'Names', now: 'Listing', was: 'Catalog', item_ids: ['core/listing'] });
    });
    await fx.expect(0, 'goal', 'check');
    assert.match(await fx.expect(1, ...init, '--force'), /uncommitted changes/);
    await fx.commit('rename a card');
    await fx.expect(0, 'goal', 'check');
    assert.equal(readJson(ledger).base, tip, 'the base never moves');
    assert.match(await fx.expect(1, 'goal', 'check', '--final'), /final: HEAD \(\w+\) is not refs\/remotes\/origin\/main/);

    // The map moves on again, so the finished ledger can no longer pass any check.
    edit(fx.path(MAP), (map) => { map.items[1].renamed_from = 'core/other'; });
    await fx.expect(1, 'goal', 'check');
    for (const label of ['../up', 'a/b', 'a..b', 'a b']) assert.match(await fx.expect(1, 'goal', 'archive', '--label', label), /--label: use/);
    const done = readFileSync(ledger, 'utf8');
    const out = await fx.expect(0, 'goal', 'archive', '--label', 'v1');
    const archived = out.match(/^Archived goal ledger -> (.+)$/m)[1];
    assert.match(archived.slice(archive.length), /^\/shop-first-release-\d{8}T\d{6}Z-[0-9a-f]{8}_v1\.json$/);
    assert.match(out, /next: run `daedalus goal init --milestone <id>`/);
    assert.equal(readFileSync(archived, 'utf8'), done);
    assert.deepEqual([statSync(archived).mode & 0o777, statSync(archive).mode & 0o777], [0o600, 0o700]);
    assert.equal(existsSync(ledger), false);
    assert.match(await fx.expect(1, 'goal', 'archive'), /Goal ledger not found/);
    assert.equal(readdirSync(archive).length, 2);
    await fx.git('checkout', '-q', '--', MAP);
    await fx.expect(0, ...init);
    assert.equal(await fx.git('status', '--porcelain'), '');
  });
});

// ---------------------------------------------------------------------------
// Skills and docs agree with each other
// ---------------------------------------------------------------------------

const read = (path) => readFileSync(join(REPO, path), 'utf8');
const skillText = (name) => {
  const { dir } = SKILLS.find((s) => s.name === name);
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), 'utf8')).join('\n');
};
const DIAL = ['skills/primitives/swarm/SKILL.md', 'skills/primitives/swarm/references/routing.md', 'rules/AGENTS.md', 'README.md', 'AGENTS.md'];

describe('skill and doc contracts', () => {
  it('ships 46 skills, and every document and the real gate agree', async () => {
    assert.equal(SKILLS.length, SKILL_COUNT);
    assert.deepEqual(['doors', 'primitives'].map((g) => SKILLS.filter((s) => s.group === g).length), [8, 38]);
    const gate = await exec(process.execPath, ['scripts/gates/check.cjs'], { cwd: REPO, env: envFor(temp('gate')) });
    assert.deepEqual([gate.status, gate.stderr], [0, '']);
    assert.match(gate.stdout, /checked 46 skills/);
    for (const file of ['package.json', 'README.md', 'AGENTS.md']) {
      const counts = [...read(file).matchAll(/\b(\d+) (?:cross-runtime (?:agent )?skills|skills total|skills across|skills \+ run)/gi)].map((m) => Number(m[1]));
      assert.ok(counts.length, `${file} states the skill count`);
      assert.deepEqual([...new Set(counts)], [SKILL_COUNT], file);
    }
    const readme = read('README.md');
    for (const { group, name } of SKILLS) assert.ok(readme.includes(`(skills/${group}/${name}/SKILL.md)`), `README links ${name}`);
    const workflows = readdirSync(join(REPO, '.github/workflows')).filter((f) => f.startsWith('reusable-')).length;
    const claimed = [...readme.matchAll(/(\d+) (?:SHA-pinned|hardened)(?: reusable)? (?:GitHub Actions )?workflows|All (\d+) hardened reusable/g)];
    assert.equal(claimed.length, 3);
    for (const [, a, b] of claimed) assert.equal(Number(a ?? b), workflows, 'README counts the reusable workflows');
  });

  it('keeps Ultra doors manual-only and free of model or effort inflation', () => {
    for (const name of ULTRA) {
      const text = skillText(name);
      assert.match(text, /^disable-model-invocation: true$/m, name);
      assert.match(text, /^ {2}allow_implicit_invocation: false$/m, name);
      if (name === 'fcu') {
        assert.match(text, /Fable Ultracode lane is optional and only for this door's read-only verification\. Never use it to write fixes/);
      } else {
        assert.doesNotMatch(text, /claude-fable|\b(?:xhigh|ultracode)\b|effort: "?(?:max|ultra)/i, name);
        for (const line of text.split('\n').filter((l) => /fable/i.test(l))) assert.match(line, /belongs to `fcu` alone/, name);
      }
    }
    for (const { name } of SKILLS) {
      for (const [call] of skillText(name).matchAll(/Skill tool[^.]*/gi)) {
        for (const ultra of ULTRA) assert.ok(!call.includes(`"${ultra}"`), `${name} must not call ${ultra}`);
      }
    }
  });

  it('describes one intensity dial everywhere', () => {
    const verbs = ['fw', 'fu', 'fg', 'fc'];
    for (const file of ['README.md', 'rules/AGENTS.md']) {
      for (const door of verbs.flatMap((v) => [v, `${v}sw`, `${v}u`, `${v}vs`])) {
        assert.ok(read(file).includes(`\`${door}\``), `${file} names ${door}`);
      }
    }
    for (const name of ULTRA) assert.match(skillText(name), /"swarm" in Tier 2 in-session (?:read-only|execute) mode/, name);
  });

  it('fans read-only sw out inside the session, and opens top-level sessions only on request', () => {
    for (const door of ['fw', 'fu', 'fc']) {
      const text = read(`skills/doors/${door}/SKILL.md`);
      const step = text.split('\n').find((l) => l.includes(`When the user invokes \`${door}sw\``));
      matchAll(step, [
        /"swarm" in Tier 2 in-session read-only mode: async `delegate_task` workers across local and linked remote hosts/,
        /top-level read-only sessions only when the user explicitly asks/,
      ]);
      assert.match(text, new RegExp(`\`${door}sw\` turns that into an aggressive read-only .*swarm across local and linked remote hosts, all inside the current session`));
    }
    assert.match(read('skills/doors/fg/SKILL.md'), /When `fgsw` targets a single PR this session owns.*in-session execute mode.*2\+ independent PRs.*PR-session execute mode/);

    // Any sentence about opening sessions for read-only work must forbid it or make it the user's explicit request.
    const doors = ['fw', 'fu', 'fg', 'fc'].map((d) => `skills/doors/${d}/SKILL.md`);
    const offending = [...DIAL, ...doors].flatMap((file) => read(file).split(/\n|(?<=[.;])\s+/)
      .filter((s) => /\bopen(?:s|ing)?\b.*\bsessions?\b|\bsessions?\b.*\bopens?\b/i.test(s) && /read-only|\bf[wuc]sw\b/i.test(s))
      .filter((s) => !/independent PRs?\b/.test(s) || /read-only sessions/.test(s))
      // Size or domain count may appear only to be ruled out. As a second reason to open sessions, it brings the old conflict back.
      .filter((s) => !/\bnever\b|\binstead of\b|\bexplicitly asks\b|\byou ask\b|explicit user request/i.test(s)
        || /\blarge\b|\bdomains\b|\bor (?:when|if|for|invokes|runs)\b/i.test(s.replace(/, never because .*|, however large,/, '')))
      .map((s) => `${file}: ${s}`));
    assert.deepEqual(offending, []);
    assert.match(read('skills/primitives/goal-ledger/SKILL.md'), /each read-only `fw`, `fu`, or `fc` track runs as an async `delegate_task` worker inside the current session/);
    for (const file of DIAL) assert.match(read(file), /in-session fan-out|inside the (?:current )?session/i, file);
    for (const file of DIAL.slice(0, 3)) assert.match(read(file), /user explicitly asks for (?:separate )?interactive sidebar threads/, file);
  });
});
