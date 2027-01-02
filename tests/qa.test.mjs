import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildBundle, buildSite } from '../src/build.mjs';
import { checkDesignMap } from '../src/check.mjs';
import { saveDraft } from '../src/drafts.mjs';
import { REUSABLE_WORKFLOW_PIN } from '../src/init.mjs';
import { createSigner, initQa } from '../src/qa-cli.mjs';
import { computeDue, loadQa, parsePrior, renderQaMatrix, summarizeQa } from '../src/qa.mjs';
import { DEFAULT_POLICY, loadDesignMap } from '../src/schema.mjs';

const BIN = fileURLToPath(new URL('../bin/daedalus.mjs', import.meta.url));
const roots = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function temp(prefix = 'qa-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

const write = (root, path, data) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`);
};
const read = (root, path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const edit = (root, path, fn) => {
  const data = read(root, path);
  fn(data);
  write(root, path, data);
};

const MAP = '.design-map/map.json';
const DECISIONS = '.design-map/decisions.json';
const CONFIG = '.design-map/qa/config.json';
const feature = (id) => `.design-map/qa/features/${id}.json`;
const PROOF = { commit: '1a2b3c4d', checked_at: '2026-01-02', evidence: 'npm test passed' };

function card(id, { kind = 'mechanism', paths, ...rest } = {}) {
  const [engine] = id.split('/');
  return {
    id, kind, tier: 'P1', engine, title: `Title ${id}`, refs: [], adrs: ['0001'], status: 'in_progress',
    scene: 'Scene text.', must_keep: ['Keep one', 'Keep two'], not_enough: ['Shallow one', 'Shallow two'],
    current_gap: 'Something is missing.', evidence: [], target_repo: 'org/demo',
    live_paths: paths ?? [`src/${id.split('/')[1]}`], ignore_paths: [],
    done_when: ['Works (test)', 'Works twice (test)'], issues: [], ...rest,
  };
}

function scenario(id, cards, rest = {}) {
  return {
    id, title: `Title ${id}`, cards, entry: 'cli', tier: 'offline', lane: 'offline', core: false,
    input: { args: ['run'] }, expect: 'exit 0', ...rest,
  };
}

/** Two covered cards, one grandfathered card, one uncovered card, and one exempt pillar. */
function repo({ qa = true } = {}) {
  const root = temp();
  for (const dir of ['alpha', 'beta', 'old', 'bare', 'loose']) write(root, `src/${dir}/index.mjs`, `export const ${dir} = 1;\n// ${dir} padding so that a rename is detected\n`);
  write(root, 'README.md', 'demo\n');
  write(root, 'package.json', '{}\n');
  write(root, 'rules.md', 'rules\n');
  write(root, MAP, {
    version: 2,
    project: { id: 'demo', name: 'Demo', repo: 'org/demo', workspace: 'none' },
    policy: { ...DEFAULT_POLICY },
    engines: [
      { id: 'core', group: 'module', name: 'Core', alias: '', role: 'Runs things.', live_paths: ['src'], ignore_paths: [] },
      { id: 'rules', group: 'pillar', name: 'Rules', alias: '', role: 'Guards things.', live_paths: [], ignore_paths: [] },
    ],
    items: [
      card('core/alpha'),
      card('core/beta', { status: 'verified', proof: PROOF }),
      card('core/old', { status: 'verified', proof: PROOF }),
      card('core/bare'),
      card('rules/process', { kind: 'pillar', paths: ['rules.md'], ...(qa && { qa_exempt: 'process-only' }) }),
    ],
  });
  write(root, DECISIONS, { version: 1, entries: [{ id: 'first', kind: 'decided', date: '2026-01-01', title: 'First', now: 'Chosen.' }] });
  if (qa) {
    write(root, CONFIG, {
      version: 1,
      lanes: { offline: { proof: 'ci', runner: ['npm', 'test'], timeout_s: 60 }, live: { proof: 'signed', runner: 'prompt' } },
      signers: [], global_paths: ['package.json', '**/*.lock'], release_cap: 2, grandfathered: ['core/old'],
    });
    write(root, feature('alpha'), {
      name: 'Alpha', reach: ['demo alpha'],
      scenarios: [
        scenario('alpha.main', ['core/alpha'], { requires_engines: ['node', 'git'] }),
        scenario('alpha.live', ['core/alpha'], { tier: 'live', lane: 'live' }),
      ],
    });
    write(root, feature('beta'), {
      name: 'Beta', reach: ['demo beta'], gotchas: ['Needs a clean cache'],
      scenarios: [
        scenario('beta.main', ['core/beta']),
        scenario('beta.smoke', ['core/beta'], { core: true }),
      ],
    });
  }
  return root;
}

const checkOnly = (root) => checkDesignMap(root, { verifyGitCommits: false });
const issuesOf = (root) => {
  try {
    checkOnly(root);
    return '';
  } catch (err) {
    return err.message;
  }
};

const git = (root, ...args) => execFileSync('git', [
  '-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args,
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root, message = 'change') => {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
};
function gitRepo(options) {
  const root = repo(options);
  git(root, 'init', '-q', '-b', 'main');
  commit(root, 'base');
  git(root, 'checkout', '-q', '-b', 'topic');
  return root;
}
/** Commit one change on top of a fresh base and compare. */
function dueAfter(change, { prior, options } = {}) {
  const root = gitRepo(options);
  change(root);
  commit(root);
  return computeDue(root, { base: 'main', prior });
}
const ids = (res) => res.due.map((s) => s.id);
const rules = (res) => res.regressions.map((r) => `${r.rule}:${r.subject}`);
const decide = (root, entry) => edit(root, DECISIONS, (d) => d.entries.push({
  id: 'second', kind: 'changed', date: '2026-01-03', title: 'Coverage change', now: 'New plan.', was: 'Old plan.', ...entry,
}));
const scenarioOf = (data, id) => data.scenarios.find((s) => s.id === id);
const cli = (args, options = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', ...options });

describe('opt-in boundary', () => {
  it('leaves check and build output of a repository without the contract untouched', () => {
    const root = repo({ qa: false });
    assert.equal(loadQa(root), null);
    const res = cli(['check', '--dir', root]);
    assert.equal(res.stdout, '[Demo] OK · modules 1 · mechanisms 4 · pillars 1 · evidence 0 · decisions 1\n');
    assert.deepEqual(Object.keys(checkOnly(root)), [
      'project', 'engines', 'pillarsCount', 'mechanisms', 'pillars', 'evidence', 'decisions', 'workspaceMembers', 'docChecked', 'proofCommits',
    ]);
    buildSite(root);
    const plain = readFileSync(join(root, '.design-map/dist/bundle.json'), 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(plain)), ['version', 'project', 'policy', 'engines', 'items', 'decisions']);

    initQa(root);
    buildSite(root);
    const { qa, ...rest } = read(root, '.design-map/dist/bundle.json');
    assert.deepEqual(qa, { scenarios: [], grandfathered: ['core/beta', 'core/old'] });
    assert.equal(`${JSON.stringify(rest, null, 2)}\n`, plain);
  });

  it('rejects feature files whose config was deleted', () => {
    const root = repo();
    rmSync(join(root, CONFIG));
    assert.match(issuesOf(root), /config\.json is missing/);
  });

  it('checks an adopted snapshot that has no git repository', () => {
    const summary = checkDesignMap(repo());
    assert.equal(summary.qaFeatures, 2);
    assert.equal(summary.qaScenarios, 4);
  });
});

describe('static validation', () => {
  const broken = (path, fn, pattern) => {
    const root = repo();
    edit(root, path, fn);
    assert.match(issuesOf(root), pattern);
  };
  const setCard = (id, patch) => (map) => Object.assign(map.items.find((x) => x.id === id), patch);
  const setScenario = (id, patch) => (data) => Object.assign(scenarioOf(data, id), patch);

  it('limits qa_exempt to known values, and process-only to pillars', () => {
    broken(MAP, setCard('core/alpha', { qa_exempt: 'process-only' }), /valid only on pillar/);
    broken(MAP, setCard('core/alpha', { qa_exempt: 'later' }), /qa_exempt: must be one of/);
    const root = repo({ qa: false });
    edit(root, MAP, setCard('core/alpha', { qa_exempt: 'library-only' }));
    assert.equal(issuesOf(root), '');
  });

  it('validates gaps', () => {
    const gap = (value) => setScenario('alpha.main', { gap: value });
    const at = (value, pattern) => broken(feature('alpha'), gap(value), pattern);
    at({ expected_failure: { error: 'boom' } }, /gap\.owner/);
    at({ owner: 'core', expected_failure: {} }, /exactly one of error or pattern/);
    at({ owner: 'core', expected_failure: { error: 'a', pattern: 'b' } }, /exactly one of error or pattern/);
    at({ owner: 'core', expected_failure: { error: ' ' } }, /error: must not be empty/);
    at({ owner: 'core', expected_failure: { pattern: '' } }, /pattern: must not be empty/);
    at({ owner: 'core', expected_failure: { pattern: 'x*' } }, /must not match empty output/);
    at({ owner: 'core', expected_failure: { pattern: '(' } }, /Invalid regular expression/);
    at({ owner: 'core', expected_failure: { error: 'boom', exit: 0 } }, /exit: must be a non-zero integer/);
    at({ owner: 'core' }, /expected_failure: must be an object/);
    const root = repo();
    edit(root, feature('alpha'), gap({ owner: 'core', expected_failure: { pattern: 'boom \\d+', exit: 2 } }));
    assert.equal(issuesOf(root), '');
  });

  it('validates links, lanes, IDs and shapes', () => {
    broken(feature('alpha'), setScenario('alpha.main', { cards: ['core/none'] }), /unknown card "core\/none"/);
    broken(feature('alpha'), setScenario('alpha.main', { cards: [] }), /cards: must be a non-empty array/);
    broken(feature('alpha'), setScenario('alpha.main', { lane: 'constructor' }), /unknown lane/);
    broken(feature('alpha'), setScenario('alpha.main', { id: 'beta.main' }), /duplicate scenario ID "beta\.main"/);
    broken(feature('alpha'), setScenario('alpha.main', { core: 'yes' }), /core: must be a boolean/);
    broken(feature('alpha'), setScenario('alpha.main', { extra: 1 }), /unknown key "extra"/);
    broken(feature('alpha'), setScenario('alpha.main', { input: { note: 'a@example.com' } }), /forbidden private/);
    broken(feature('alpha'), setScenario('alpha.main', { id: { toString: 0 }, lane: { toString: 0 }, cards: [{ toString: 0 }] }), /kebab-case or dotted ID/);
    broken(feature('alpha'), (d) => { d.reach = []; }, /reach: must be a non-empty array/);
    broken(feature('alpha'), (d) => { d.scenarios = [null]; }, /scenarios\[0\]: must be an object/);
  });

  it('validates the config', () => {
    const at = (patch, pattern) => broken(CONFIG, (c) => Object.assign(c, patch), pattern);
    at({ version: 2 }, /version: must be 1/);
    at({ lanes: {} }, /lanes: must be a non-empty object/);
    at({ release_cap: 0 }, /release_cap: must be a positive integer/);
    at({ global_paths: ['../x'] }, /inside the repository/);
    at({ global_paths: ['*.{js,ts}'] }, /supports only/);
    at({ grandfathered: ['core/none'] }, /unknown card "core\/none"/);
    at({ grandfathered: ['core/old', 'rules/process'] }, /already qa_exempt/);
    at({ signers: [{ id: 'ci', public_key: 'AAAA', lanes: ['live'] }] }, /Ed25519/);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    at({ signers: [{ id: 'ci', public_key: rsa, lanes: ['live'] }] }, /Ed25519/);
    at({ signers: [{ id: 'ci', public_key: 'AAAA', lanes: ['none'] }] }, /unknown lane "none"/);
  });

  it('caps core live and manual scenarios', () => {
    const root = repo();
    edit(root, feature('alpha'), (d) => {
      scenarioOf(d, 'alpha.live').core = true;
      d.scenarios.push(scenario('alpha.hand', ['core/alpha'], { tier: 'manual', lane: 'live', core: true }));
    });
    assert.equal(issuesOf(root), '');
    edit(root, CONFIG, (c) => { c.release_cap = 1; });
    assert.match(issuesOf(root), /2 core live and manual scenarios exceed the cap of 1/);
  });

  it('requires an offline scenario and no open gap on a verified card', () => {
    const only = (tier) => (d) => { d.scenarios = [scenario('beta.main', ['core/beta'], { tier, lane: 'live' })]; };
    broken(feature('beta'), only('live'), /item\(core\/beta\): verified status requires/);
    broken(feature('beta'), only('manual'), /item\(core\/beta\): verified status requires/);
    const gap = { owner: 'core', expected_failure: { error: 'boom' } };
    broken(feature('beta'), setScenario('beta.main', { gap }), /blocked by the open gap in scenario "beta\.main"/);
    // A gap on a live scenario blocks it too.
    broken(feature('beta'), setScenario('beta.main', { tier: 'live', lane: 'live', gap }), /blocked by the open gap/);
    broken(CONFIG, (c) => { c.grandfathered = []; }, /item\(core\/old\): verified status requires/);
  });
});

describe('qa init', () => {
  it('seeds a passing config once, with the verified cards grandfathered', () => {
    const root = repo({ qa: false });
    const res = initQa(root);
    assert.equal(res.grandfathered, 2);
    const config = read(root, CONFIG);
    assert.deepEqual(config.grandfathered, ['core/beta', 'core/old']);
    assert.deepEqual(config.global_paths, ['package.json']);
    assert.equal(issuesOf(root), '');

    edit(root, CONFIG, (c) => { c.grandfathered = ['core/old']; });
    assert.deepEqual(initQa(root).created, []);
    assert.deepEqual(read(root, CONFIG).grandfathered, ['core/old']);
  });

  it('asks for an offline runner only when a new config had nothing to detect one from', () => {
    const hint = /^  next: set lanes\.offline\.runner in \.design-map\/qa\/config\.json to your project's test command/m;
    const init = (root) => {
      const res = cli(['qa', 'init', '--dir', root]);
      assert.equal(res.status, 0, res.stderr);
      return res.stdout;
    };
    const other = repo({ qa: false });
    rmSync(join(other, 'package.json'));
    assert.match(init(other), hint);
    assert.doesNotMatch(init(other), hint, 'an existing config is the user\'s');
    assert.doesNotMatch(init(repo({ qa: false })), hint);
    const cargo = repo({ qa: false });
    rmSync(join(cargo, 'package.json'));
    write(cargo, 'Cargo.toml', '[workspace]\nmembers = []\n');
    assert.doesNotMatch(init(cargo), hint);
  });

  it('shows in both help texts that --with-ci and --signer exclude each other', () => {
    for (const args of [['qa', '--help'], ['qa', 'init', '--help'], ['--help']]) {
      assert.match(cli(args).stdout, / init +\[--with-ci \[--force\]\] \| --signer <id>/, args.join(' '));
    }
  });

  it('creates a private signing key outside git and prints only its public half', () => {
    const root = repo();
    const home = temp('qa-home-');
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const res = cli(['qa', 'init', '--signer', 'owner', '--dir', root], { env });
    assert.equal(res.status, 0, res.stderr);
    const path = join(home, '.config/daedalus/qa-keys/demo-owner.pem');
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.doesNotMatch(res.stdout + res.stderr, /PRIVATE KEY-/);
    const signer = JSON.parse(res.stdout);
    const expected = createPublicKey(createPrivateKey(readFileSync(path))).export({ type: 'spki', format: 'der' }).toString('base64');
    assert.deepEqual(signer, { id: 'owner', public_key: expected, lanes: ['live'] });
    edit(root, CONFIG, (c) => c.signers.push(signer));
    assert.equal(issuesOf(root), '');

    const before = readFileSync(path, 'utf8');
    const again = cli(['qa', 'init', '--signer', 'owner', '--dir', root], { env });
    assert.equal(again.status, 1);
    assert.match(again.stderr, /Refusing to overwrite/);
    assert.equal(readFileSync(path, 'utf8'), before);
  });

  it('creates no key for an invalid contract, and covers every lane when none is signed', () => {
    const root = repo();
    const keyDir = join(temp(), 'keys');
    write(root, feature('alpha'), '{');
    assert.throws(() => createSigner(root, 'owner', { keyDir }), /Invalid JSON/);
    const ci = repo({ qa: false });
    initQa(ci);
    edit(ci, CONFIG, (c) => { delete c.lanes.live; });
    assert.equal(existsSync(keyDir), false);
    assert.deepEqual(createSigner(ci, 'owner', { keyDir }).signer.lanes, ['offline']);
  });

  it('refuses a key location inside a git repository, and an unsafe signer ID', () => {
    const root = gitRepo();
    assert.throws(() => createSigner(root, 'owner', { keyDir: join(root, 'keys') }), /outside any git working tree/);
    assert.equal(existsSync(join(root, 'keys')), false);
    assert.throws(() => createSigner(root, '../owner', { keyDir: temp() }), /kebab-case/);
  });
});

describe('qa init --with-ci', () => {
  const OFFLINE = '.github/workflows/qa-offline.yml';
  const PROOF_CI = '.github/workflows/qa-proof.yml';
  const text = (root, path) => readFileSync(join(root, path), 'utf8');
  const gate = `uses: thisisjun786/t3-daedalus/.github/workflows/reusable-qa-gate.yml@${REUSABLE_WORKFLOW_PIN} # v0.4.0`;
  const installed = (tool) => spawnSync(tool, ['--version']).status === 0;

  it('scaffolds both pinned callers, and only when asked', () => {
    const plain = repo({ qa: false });
    assert.equal(cli(['qa', 'init', '--dir', plain]).status, 0);
    assert.equal(existsSync(join(plain, '.github')), false);

    const root = repo({ qa: false });
    const res = cli(['qa', 'init', '--with-ci', '--dir', root]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /created: .*qa-offline\.yml, .*qa-proof\.yml/);
    for (const [path, on, mode] of [[OFFLINE, 'pull_request', 'offline'], [PROOF_CI, 'pull_request_target', 'proof']]) {
      const yaml = text(root, path);
      assert.ok(yaml.includes(gate));
      assert.match(yaml, new RegExp(`^on: ${on}(?: #.*)?$`, 'm'));
      assert.match(yaml, new RegExp(`^      mode: ${mode}$`, 'm'));
      assert.match(yaml, new RegExp(`^      design_map_ref: ${REUSABLE_WORKFLOW_PIN}$`, 'm'));
      assert.match(yaml, /^permissions: \{\}$/m);
      // The called workflow's offline job requests both, and GitHub refuses to start a caller that grants less.
      assert.match(yaml, /^    permissions:\n      contents: read\n      actions: read/m);
      assert.doesNotMatch(yaml, /working_directory|: write|secrets|@main\b/);
    }
    assert.match(text(root, OFFLINE), /^  qa-offline:$[^]*^      lane: 'offline'$/m);
    assert.match(text(root, PROOF_CI), /# zizmor: ignore\[dangerous-triggers\]/);
    assert.equal(issuesOf(root), '');
  });

  it('keeps existing workflows without --force, and never resets the contract', () => {
    const root = repo();
    const config = text(root, CONFIG);
    write(root, OFFLINE, 'mine\n');
    const kept = cli(['qa', 'init', '--with-ci', '--dir', root]);
    assert.equal(kept.status, 0, kept.stderr);
    assert.match(kept.stdout, /created: \.github\/workflows\/qa-proof\.yml\n/);
    assert.match(kept.stdout, /skipped \(already exists\): .*qa-offline\.yml/);
    assert.equal(text(root, OFFLINE), 'mine\n');

    const forced = cli(['qa', 'init', '--with-ci', '--force', '--dir', root]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(forced.stdout, /overwritten: .*qa-offline\.yml, .*qa-proof\.yml/);
    assert.ok(text(root, OFFLINE).includes(gate));
    assert.equal(text(root, CONFIG), config);
  });

  it('calls one offline job per CI lane that the contract declares', () => {
    const root = repo({ qa: false });
    initQa(root);
    edit(root, CONFIG, (c) => { c.lanes = { smoke: c.lanes.offline, null: c.lanes.offline, live: c.lanes.live }; });
    initQa(root, { withCi: true });
    // Quoted, because YAML reads a bare null, true or 123 as something other than a string.
    assert.deepEqual(text(root, OFFLINE).match(/^      lane: .*$/gm), ["      lane: 'smoke'", "      lane: 'null'"]);

    const signed = repo({ qa: false });
    initQa(signed);
    edit(signed, CONFIG, (c) => { delete c.lanes.offline; });
    assert.deepEqual(initQa(signed, { withCi: true }).created, [PROOF_CI]);
  });

  it('writes the callers of a nested project at the git root', () => {
    const outer = temp();
    git(outer, 'init', '-q');
    const root = join(outer, "packages/it's");
    mkdirSync(dirname(root), { recursive: true });
    renameSync(repo({ qa: false }), root);
    const first = initQa(root, { withCi: true });
    assert.deepEqual(first.created.slice(-2), [`../../${OFFLINE}`, `../../${PROOF_CI}`]);
    assert.equal(existsSync(join(root, '.github')), false);
    for (const path of [OFFLINE, PROOF_CI]) {
      assert.match(text(outer, path), /^      working_directory: 'packages\/it''s'$/m);
    }
    assert.deepEqual(initQa(root, { withCi: true }).created, []);
  });

  it('rejects flag combinations that would be ignored', () => {
    const root = repo();
    assert.match(cli(['qa', 'init', '--force', '--dir', root]).stderr, /--force only applies to --with-ci/);
    assert.match(cli(['qa', 'init', '--with-ci', '--signer', 'owner', '--dir', root]).stderr, /separately/);
  });

  const lint = (tool, args) => it(`generates YAML that passes ${tool}`, { skip: !installed(tool) && `${tool} is not installed` }, () => {
    const root = repo({ qa: false });
    initQa(root, { withCi: true });
    const res = spawnSync(tool, [...args, join(root, OFFLINE), join(root, PROOF_CI)], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
  });
  lint('actionlint', []);
  lint('zizmor', ['--offline', '--persona=regular', '--no-progress']);
});

describe('qa due selection', () => {
  it('keeps the core floor and ignores files outside every live path', () => {
    const res = dueAfter((root) => write(root, 'README.md', 'new\n'));
    assert.deepEqual(ids(res), ['beta.smoke']);
    assert.deepEqual(res.unmapped_files, ['README.md']);
    assert.equal(res.full, false);
    assert.equal(res.ok, true);
  });

  it('selects by touched live path', () => {
    const res = dueAfter((root) => write(root, 'src/alpha/index.mjs', 'changed\n'));
    assert.deepEqual(ids(res), ['alpha.main', 'beta.smoke']);
    assert.deepEqual(res.touched_cards, ['core/alpha']);
    assert.deepEqual(res.due[0].reasons, ['touched:core/alpha']);
  });

  it('counts both sides of a rename', () => {
    const res = dueAfter((root) => renameSync(join(root, 'src/alpha/index.mjs'), join(root, 'src/beta/moved.mjs')));
    assert.deepEqual(res.changed_files, ['src/alpha/index.mjs', 'src/beta/moved.mjs']);
    assert.deepEqual(res.touched_cards, ['core/alpha', 'core/beta']);
    assert.deepEqual(ids(res), ['alpha.main', 'beta.main', 'beta.smoke']);
  });

  it('matches the union of base and head live paths', () => {
    const res = dueAfter((root) => {
      write(root, 'src/alpha/index.mjs', 'changed\n');
      edit(root, MAP, (m) => { m.items[0].live_paths = ['src/loose']; });
    });
    assert.deepEqual(res.touched_cards, ['core/alpha']);
    assert.ok(ids(res).includes('alpha.main'));
  });

  it('selects the scenarios of a changed card or feature file', () => {
    const promoted = dueAfter((root) => edit(root, MAP, (m) => Object.assign(m.items[0], { status: 'verified', proof: PROOF })));
    assert.deepEqual(promoted.due.find((s) => s.id === 'alpha.main').reasons, ['card-changed:core/alpha']);
    const edited = dueAfter((root) => edit(root, feature('alpha'), (d) => { d.name = 'Alpha two'; }));
    assert.deepEqual(edited.due.find((s) => s.id === 'alpha.main').reasons, ['feature-changed']);
  });

  it('expands to the full offline suite on a global path, glob or config change', () => {
    const full = ['alpha.main', 'beta.main', 'beta.smoke'];
    assert.deepEqual(ids(dueAfter((root) => write(root, 'package.json', '{"a":1}\n'))), full);
    assert.deepEqual(ids(dueAfter((root) => write(root, 'deep/dir/x.lock', 'x\n'))), full);
    assert.deepEqual(ids(dueAfter((root) => edit(root, CONFIG, (c) => { c.release_cap = 3; }))), full);
    // Dropping a global path in the same change does not hide it.
    const dropped = dueAfter((root) => {
      write(root, 'package.json', '{"a":1}\n');
      edit(root, CONFIG, (c) => { c.global_paths = []; });
    });
    assert.ok(dropped.full_reasons.some((r) => /matches global path/.test(r)));
  });

  it('expands to the full offline suite when coverage of a product file is missing or ambiguous', () => {
    const loose = dueAfter((root) => write(root, 'src/loose/index.mjs', 'changed\n'));
    assert.match(loose.full_reasons[0], /no card with an offline scenario/);
    const old = dueAfter((root) => write(root, 'src/old/index.mjs', 'changed\n'));
    assert.match(old.full_reasons[0], /core\/old without an offline scenario/);
    assert.equal(old.ok, true);
    assert.equal(old.due.length, 3);
  });

  it('adds prior failures without removing anything', () => {
    const change = (root) => write(root, 'README.md', 'new\n');
    const res = dueAfter(change, { prior: ['alpha.main', 'alpha.live', 'gone'] });
    assert.deepEqual(ids(res), ['alpha.main', 'beta.smoke']);
    assert.equal(res.warnings.length, 2);
    assert.deepEqual(parsePrior({ failures: ['a', { id: 'b' }, 'a'] }), ['a', 'b']);
    for (const bad of [null, {}, { failures: 'a' }, [1], [{}]]) assert.throws(() => parsePrior(bad), /--prior/);
  });

  it('compares from the merge base, so progress on the base branch is not a deletion', () => {
    const root = gitRepo();
    git(root, 'checkout', '-q', 'main');
    write(root, feature('later'), { name: 'Later', reach: ['x'], scenarios: [scenario('later.main', ['core/alpha'])] });
    commit(root);
    git(root, 'checkout', '-q', 'topic');
    write(root, 'README.md', 'new\n');
    commit(root);
    const res = computeDue(root, { base: 'main' });
    assert.deepEqual(res.regressions, []);
    assert.deepEqual(res.changed_files, ['README.md']);
  });

  it('works when the design map sits in a subdirectory of the repository', () => {
    const outer = temp();
    const inner = join(outer, 'packages/demo');
    mkdirSync(dirname(inner), { recursive: true });
    renameSync(repo(), inner);
    git(outer, 'init', '-q', '-b', 'main');
    commit(outer);
    git(outer, 'checkout', '-q', '-b', 'topic');
    write(inner, 'src/alpha/index.mjs', 'changed\n');
    commit(outer);
    assert.deepEqual(computeDue(inner, { base: 'main' }).changed_files, ['src/alpha/index.mjs']);
  });

  it('matches live and global paths whose case differs from the one Git records', () => {
    const root = gitRepo();
    edit(root, MAP, (m) => { m.items[0].live_paths = ['SRC/Alpha']; });
    edit(root, CONFIG, (c) => { c.global_paths = ['PACKAGE.json']; });
    git(root, 'checkout', '-q', 'main');
    commit(root);
    git(root, 'checkout', '-q', '-B', 'topic');
    write(root, 'src/alpha/index.mjs', 'changed\n');
    commit(root);
    assert.deepEqual(computeDue(root, { base: 'main' }).touched_cards, ['core/alpha']);
    write(root, 'package.json', '{"a":1}\n');
    commit(root);
    assert.equal(computeDue(root, { base: 'main' }).full, true);
  });

  it('expands to the full offline suite when a submodule pointer moves', () => {
    const root = gitRepo();
    const pin = (sha) => {
      git(root, 'update-index', '--add', '--cacheinfo', `160000,${sha},tools/ext`);
      git(root, 'commit', '-q', '-m', 'pin');
    };
    git(root, 'config', 'diff.ignoreSubmodules', 'all');
    pin('1'.repeat(40));
    git(root, 'branch', '-f', 'main');
    pin('2'.repeat(40));
    const res = computeDue(root, { base: 'main' });
    assert.deepEqual(res.full_reasons, ['submodule tools/ext changed']);
    assert.equal(res.due.length, 3);
  });

  it('fails closed on unreadable git state', () => {
    const root = gitRepo();
    for (const base of ['no-such-ref', '0'.repeat(40), '--all', '']) {
      assert.throws(() => computeDue(root, { base }), { code: 'GIT_FAILED' }, base);
    }
    assert.throws(() => computeDue(root, { base: 'main', head: 'nope' }), { code: 'GIT_FAILED' });
    assert.throws(() => computeDue(repo(), { base: 'main' }), { code: 'GIT_FAILED' });
    git(root, 'checkout', '-q', '--orphan', 'island');
    commit(root);
    assert.throws(() => computeDue(root, { base: 'main' }), /merge-base failed/);

    const res = cli(['qa', 'due', '--base', 'no-such-ref', '--json', '--dir', root]);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /Cannot resolve --base/);
  });

  it('fails closed on an invalid or absent contract at the head commit', () => {
    assert.throws(() => dueAfter((root) => edit(root, feature('alpha'), (d) => { d.scenarios[0].cards = ['core/none']; })), /QA contract is invalid/);
    assert.throws(() => dueAfter((root) => write(root, feature('alpha'), '{')), /Invalid JSON/);
    assert.throws(() => dueAfter(() => {}, { options: { qa: false } }), { code: 'QA_NOT_ADOPTED' });
  });
});

describe('qa due contract regressions', () => {
  /** The change is a regression by itself, and passes with a matching new decision when `approval` is given. */
  const regression = (change, expected, approval) => {
    assert.deepEqual(rules(dueAfter(change)), expected);
    if (!approval) {
      // No decision can approve it.
      const res = dueAfter((root) => { change(root); decide(root, { item_ids: ['core/alpha', 'core/beta', 'core/old'] }); });
      assert.deepEqual(rules(res), expected);
      return;
    }
    assert.deepEqual(rules(dueAfter((root) => { change(root); decide(root, approval); })), []);
    assert.deepEqual(rules(dueAfter((root) => { change(root); decide(root, { ...approval, kind: 'decided' }); })), expected);
    assert.deepEqual(rules(dueAfter((root) => { change(root); decide(root, { item_ids: ['core/old'] }); })), expected);
    // An entry that `check` would reject approves nothing.
    assert.deepEqual(rules(dueAfter((root) => { change(root); decide(root, { ...approval, was: undefined }); })), expected);
  };
  const inFeature = (name, id, patch) => (root) => edit(root, feature(name), (d) => Object.assign(scenarioOf(d, id), patch));

  it('blocks deleting the config', () => {
    regression((root) => rmSync(join(root, CONFIG)), ['config-deleted:.design-map/qa/config.json']);
  });

  it('blocks growing the grandfathered list but not shrinking it', () => {
    regression((root) => edit(root, CONFIG, (c) => c.grandfathered.push('core/bare')), ['grandfathered-grew:core/bare']);
    const shrunk = dueAfter((root) => {
      edit(root, CONFIG, (c) => { c.grandfathered = []; });
      edit(root, feature('alpha'), (d) => d.scenarios.push(scenario('old.main', ['core/old'])));
    });
    assert.deepEqual(shrunk.regressions, []);
  });

  it('blocks promoting a grandfathered card', () => {
    const root = repo();
    edit(root, MAP, (m) => { m.items[2].status = 'in_progress'; });
    git(root, 'init', '-q', '-b', 'main');
    commit(root);
    git(root, 'checkout', '-q', '-b', 'topic');
    edit(root, MAP, (m) => { m.items[2].status = 'verified'; });
    decide(root, { item_ids: ['core/old'] });
    commit(root);
    assert.deepEqual(rules(computeDue(root, { base: 'main' })), ['grandfathered-promoted:core/old']);
  });

  it('blocks a new exemption without a decision naming the card', () => {
    regression((root) => edit(root, MAP, (m) => { m.items[0].qa_exempt = 'library-only'; }),
      ['exempt-unapproved:core/alpha'], { item_ids: ['core/alpha'] });
  });

  it('blocks touching a card that links no offline scenario', () => {
    regression((root) => write(root, 'src/bare/index.mjs', 'changed\n'), ['touched-card-unlinked:core/bare']);
    const shipped = dueAfter((root) => {
      write(root, 'src/bare/index.mjs', 'changed\n');
      edit(root, feature('alpha'), (d) => d.scenarios.push(scenario('bare.main', ['core/bare'])));
    });
    assert.deepEqual(shipped.regressions, []);
    assert.deepEqual(dueAfter((root) => write(root, 'rules.md', 'new\n')).regressions, []);
  });

  it('blocks deleting or renaming a scenario', () => {
    const drop = (root) => edit(root, feature('beta'), (d) => { d.scenarios = d.scenarios.filter((s) => s.id !== 'beta.main'); });
    regression(drop, ['scenario-removed:beta.main'], { item_ids: ['core/beta'] });
    regression(drop, ['scenario-removed:beta.main'], { now: 'Dropped beta.main. It repeated the smoke run.' });
    regression(inFeature('beta', 'beta.main', { id: 'beta.renamed' }), ['scenario-removed:beta.main'], { item_ids: ['core/beta'] });
    // A longer ID does not name a shorter one.
    assert.deepEqual(rules(dueAfter((root) => { drop(root); decide(root, { now: 'Dropped beta.main.extra and x-beta.main.' }); })),
      ['scenario-removed:beta.main']);
  });

  it('blocks each way of weakening a scenario', () => {
    const live = { item_ids: ['core/alpha'] };
    const gap = { owner: 'core', expected_failure: { error: 'boom' } };
    regression(inFeature('beta', 'beta.main', { tier: 'live', lane: 'live' }), ['scenario-tier-downgraded:beta.main'], { item_ids: ['core/beta'] });
    regression(inFeature('alpha', 'alpha.live', { tier: 'manual' }), ['scenario-tier-downgraded:alpha.live'], live);
    regression(inFeature('beta', 'beta.smoke', { core: false }), ['scenario-core-removed:beta.smoke'], { item_ids: ['core/beta'] });
    regression(inFeature('alpha', 'alpha.main', { requires_engines: ['node'] }), ['scenario-engines-shrunk:alpha.main'], live);
    regression(inFeature('alpha', 'alpha.main', { gap }), ['scenario-gap-opened:alpha.main'], live);
    regression(inFeature('alpha', 'alpha.main', { cards: ['core/bare'] }), ['scenario-cards-shrunk:alpha.main'], live);
  });

  it('blocks deleting a touched card that never had an offline scenario', () => {
    regression((root) => {
      write(root, 'src/bare/index.mjs', 'changed\n');
      edit(root, MAP, (m) => { m.items = m.items.filter((x) => x.id !== 'core/bare'); });
    }, ['touched-card-deleted:core/bare'], { now: 'Retired core/bare.' });
  });

  it('does not accept an old decision relabeled as changed', () => {
    const res = dueAfter((root) => {
      edit(root, MAP, (m) => { m.items[0].qa_exempt = 'library-only'; });
      edit(root, DECISIONS, (d) => Object.assign(d.entries[0], { kind: 'changed', was: 'Before.', item_ids: ['core/alpha'] }));
    });
    assert.deepEqual(rules(res), ['exempt-unapproved:core/alpha']);
  });

  it('ignores a decision that the base already had', () => {
    const root = repo();
    decide(root, { item_ids: ['core/alpha'] });
    git(root, 'init', '-q', '-b', 'main');
    commit(root);
    git(root, 'checkout', '-q', '-b', 'topic');
    edit(root, MAP, (m) => { m.items[0].qa_exempt = 'library-only'; });
    commit(root);
    assert.deepEqual(rules(computeDue(root, { base: 'main' })), ['exempt-unapproved:core/alpha']);
  });

  it('lets a repository adopt the contract', () => {
    const res = dueAfter((root) => initQa(root), { options: { qa: false } });
    assert.deepEqual(res.regressions, []);
    assert.deepEqual(res.due, []);
  });

  it('exits 1 with the report on a regression, and 0 with a warning on a dirty tree', () => {
    const root = gitRepo();
    write(root, 'README.md', 'uncommitted\n');
    const clean = cli(['qa', 'due', '--base', 'main', '--dir', root]);
    assert.equal(clean.status, 0);
    assert.match(clean.stderr, /uncommitted changes are not included/);
    rmSync(join(root, feature('beta')));
    edit(root, MAP, (m) => { m.items[1].status = 'in_progress'; m.items[1].current_gap = 'Reopened.'; });
    commit(root);
    const res = cli(['qa', 'due', '--base', 'main', '--json', '--dir', root]);
    assert.equal(res.status, 1);
    assert.equal(JSON.parse(res.stdout).ok, false);
    assert.equal(JSON.parse(res.stdout).regressions.length, 2);
  });
});

describe('qa CLI surface', () => {
  it('rejects unknown flags and unknown commands', () => {
    const root = repo();
    assert.equal(cli(['qa', 'due', '--dir', root]).status, 1);
    assert.match(cli(['qa', 'due', '--base', 'main', '--jsn', '--dir', root]).stderr, /Unknown option '--jsn'/);
    for (const sub of ['run', 'verify']) assert.match(cli(['qa', sub, '--anything']).stderr, /Unknown option '--anything'/);
    assert.equal(cli(['qa', 'walk']).status, 2);
    const swallowed = cli(['qa', 'due', '--base', '--help', '--json', '--dir', root]);
    assert.equal(swallowed.status, 1);
    assert.equal(swallowed.stdout, '');
    assert.equal(cli(['qa', 'due', '--help']).status, 0);
    assert.match(cli(['--help']).stdout, /qa {7}init/);
  });
});

describe('generated views', () => {
  it('renders the matrix deterministically', () => {
    const root = repo();
    edit(root, feature('alpha'), (d) => Object.assign(d.scenarios[0], {
      title: 'Pipes | and <tags>', gap: { owner: 'core', expected_failure: { error: 'boom', exit: 3 } },
    }));
    const { map } = loadDesignMap(root);
    const text = renderQaMatrix(loadQa(root), map);
    assert.equal(text, renderQaMatrix({ ...loadQa(root), features: loadQa(root).features.reverse() }, map));
    assert.ok(text.includes('| `alpha.main` | Pipes \\| and &lt;tags> | `core/alpha` | cli | offline / offline | no | node, git | core: error "boom", exit 3 |'));
    assert.ok(text.includes('**Grandfathered:** `core/old`'));
    assert.ok(text.includes('**Exempt:** `rules/process` (process-only)'));
    assert.ok(text.indexOf('## Alpha') < text.indexOf('## Beta'));
    assert.equal(cli(['qa', 'matrix', '--dir', root, '--out', 'docs/QA.md']).status, 0);
    assert.equal(readFileSync(join(root, 'docs/QA.md'), 'utf8'), text);
  });

  it('refuses a matrix for an invalid or absent contract', () => {
    const root = repo();
    edit(root, CONFIG, (c) => { c.version = 9; });
    assert.equal(cli(['qa', 'matrix', '--dir', root]).status, 1);
    assert.match(cli(['qa', 'matrix', '--dir', repo({ qa: false })]).stderr, /qa init/);
  });

  it('embeds only declared data in the bundle', () => {
    const { qa } = buildBundle(loadDesignMap(repo()));
    assert.deepEqual(qa.grandfathered, ['core/old']);
    assert.deepEqual(qa.scenarios[0], {
      id: 'alpha.main', title: 'Title alpha.main', feature: 'alpha', cards: ['core/alpha'], entry: 'cli', tier: 'offline', lane: 'offline', core: false,
    });
    assert.equal(summarizeQa({ config: undefined, features: [] }), undefined);
  });

  it('accepts a draft that renames a card with declared scenarios', () => {
    const root = repo();
    const { map, decisions } = loadDesignMap(root);
    map.items[1].id = 'core/renamed';
    const dataDir = temp();
    assert.ok(saveDraft(dataDir, { id: 'demo', dir: root }, { map, decisions }));
    const bundle = buildBundle({ ...loadDesignMap(root), map, decisions });
    assert.equal(bundle.items[1].id, 'core/renamed');
  });
});
