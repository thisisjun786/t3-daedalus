import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkDesignMap } from '../src/check.mjs';
import { DEFAULT_POLICY, PRIVATE_RE } from '../src/schema.mjs';
import {
  checkGoal, findCycle, findPrivateLeaks, initGoal, nextTracks, renderGoalBrief, validateLedger, writesOverlap,
} from '../src/goal.mjs';
import { createSigner } from '../src/qa-cli.mjs';
import { runQa } from '../src/qa-run.mjs';

const BIN = fileURLToPath(new URL('../bin/daedalus.mjs', import.meta.url));
const SHIM = fileURLToPath(new URL('../bin/design-map.mjs', import.meta.url));
const FAKE_SHA = 'deadbeef'.repeat(5);
// Built at run time, so this file never trips a private-text scan.
const PRIVATE = {
  thread: 't3-' + 'thread://env/abc',
  linuxHome: '/ho' + 'me/alice/work',
  macHome: '/U' + 'sers/alice/work',
  tailnet: 'box.tail1234.ts' + '.net',
  email: 'alice' + '@' + 'example.org',
};

const temps = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = 'goal-test-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

function git(root, ...args) {
  return execFileSync('git', [
    '-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeJson(path, data) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

function card(id, overrides = {}) {
  return {
    id, kind: 'mechanism', tier: 'P0', engine: 'core', title: `Card ${id}`, milestone: 'm1',
    refs: [], adrs: [], status: 'planned',
    scene: 'A user resumes a run and sees every earlier step.',
    must_keep: ['Keeps step order', 'Keeps step results'],
    not_enough: ['Only the last step survives', 'Order is guessed'],
    current_gap: 'Steps vanish on restart.',
    evidence: [], target_repo: 'org/demo', live_paths: ['src'], ignore_paths: [],
    done_when: ['Resume keeps order (test)', 'Resume keeps results (test)'],
    issues: [],
    ...overrides,
  };
}

const verified = (commit) => ({
  status: 'verified', proof: { commit, checked_at: '2026-05-01', evidence: 'npm test passed' },
});

function mapOf(items) {
  return {
    version: 2,
    project: { id: 'demo', name: 'Demo', repo: 'org/demo', workspace: 'none' },
    policy: { ...DEFAULT_POLICY },
    engines: [{
      id: 'core', group: 'module', name: 'Core', alias: '', role: 'Runs steps.', live_paths: ['src'], ignore_paths: [],
    }],
    milestones: [{ id: 'm1', label: 'First', github_milestone: 'First' }, { id: 'm2', label: 'Second' }, { id: 'm3', label: 'Third' }],
    items,
  };
}

function track(id, overrides = {}) {
  return {
    id, after: [], door: 'fg', playbook: 'feature', harden: false, writes: [], pr: null, thread: null, merged: false,
    ...overrides,
  };
}

function ledgerOf(cards, tracks = [], gates = [], overrides = {}) {
  return { version: 1, project: 'demo', milestone: 'm1', base: FAKE_SHA, cards, tracks, gates, ...overrides };
}

/** A real repository plus a ledger path outside it. */
function fixture(items, { entries = [], noGit = false } = {}) {
  const root = tempDir();
  const ledger = join(tempDir('goal-ledger-'), 'goals/demo.json');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/index.mjs'), 'export const v = 1;\n');
  const fx = {
    root, ledger,
    setMap(next) {
      writeJson(join(root, '.design-map/map.json'), mapOf(next));
    },
    commit(message = 'change') {
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '--allow-empty', '-m', message);
      return git(root, 'rev-parse', 'HEAD');
    },
    save(data) {
      writeJson(ledger, { ...data, base: data.base === FAKE_SHA ? fx.base : data.base });
    },
  };
  fx.setMap(items);
  writeJson(join(root, '.design-map/decisions.json'), { version: 1, entries });
  if (!noGit) {
    git(root, 'init', '-q', '-b', 'main');
    fx.base = fx.commit('base');
  }
  return fx;
}

function run(args, options = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', ...options });
}

function issuesOf(fn) {
  try {
    fn();
  } catch (err) {
    assert.equal(err.code, 'VALIDATION_FAILED', err.stack);
    return err.issues.join('\n');
  }
  return '';
}

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  return { next, int, pick: (list) => list[int(list.length)] };
}

describe('proof commits', () => {
  it('accepts real full and short SHAs and rejects fakes, trees and ref names', () => {
    const fx = fixture([card('core/a')]);
    git(fx.root, 'branch', 'abcdef1');
    const tree = git(fx.root, 'rev-parse', 'HEAD^{tree}');
    for (const sha of [fx.base, fx.base.slice(0, 10)]) {
      fx.setMap([card('core/a', verified(sha))]);
      assert.equal(checkDesignMap(fx.root).proofCommits, 1);
    }
    for (const sha of [FAKE_SHA, tree, 'abcdef1']) {
      fx.setMap([card('core/a', verified(sha))]);
      assert.match(issuesOf(() => checkDesignMap(fx.root)), /is not a commit in this repository/);
      assert.equal(checkDesignMap(fx.root, { verifyGitCommits: false }).proofCommits, 0);
    }
  });

  it('skips outside git, ignores hook variables, and fails closed on a broken repository', () => {
    const plain = fixture([card('core/a', verified(FAKE_SHA))], { noGit: true });
    assert.equal(checkDesignMap(plain.root).proofCommits, 0);

    const other = fixture([card('core/a')]);
    const fx = fixture([card('core/a')]);
    fx.setMap([card('core/a', verified(fx.commit('only in this repository')))]);
    const hook = run(['check', '--dir', fx.root], { env: { ...process.env, GIT_DIR: join(other.root, '.git') } });
    assert.match(hook.stdout, /proof commits 1/, hook.stderr);

    writeFileSync(join(plain.root, '.git'), 'gitdir: nowhere\n');
    assert.match(issuesOf(() => checkDesignMap(plain.root)), /Cannot read the git repository/);
  });

  it('explains a shallow clone', () => {
    const fx = fixture([card('core/a')]);
    fx.setMap([card('core/a', verified(fx.base))]);
    fx.commit();
    const clone = join(tempDir(), 'clone');
    git(fx.root, 'clone', '-q', '--depth', '1', `file://${fx.root}`, clone);
    assert.match(issuesOf(() => checkDesignMap(clone)), /shallow clone: fetch full history/);
  });
});

describe('private text', () => {
  it('matches private forms and leaves repository paths alone', () => {
    for (const text of Object.values(PRIVATE)) assert.match(`see ${text} now`, PRIVATE_RE);
    for (const text of ['src/home/index.ts', 'https://example.org/home/', 'core/home-page']) {
      assert.doesNotMatch(text, PRIVATE_RE);
    }
  });

  it('matches blocklisted hosts on alphanumeric boundaries without echoing them', () => {
    const text = 'ok\nuse mac-1에서\nMAC-1.local\nmac-10 is fine';
    const leaks = findPrivateLeaks(text, ['mac-1']);
    assert.deepEqual(leaks, ['line 2: blocklisted term', 'line 3: blocklisted term']);
    assert.deepEqual(findPrivateLeaks('a+b', ['a.b']), []);
  });
});

describe('goal init', () => {
  it('seeds incomplete cards of the milestone at HEAD and never overwrites silently', () => {
    const fx = fixture([card('core/a'), card('core/b', { milestone: 'm2' })]);
    fx.setMap([card('core/a'), card('core/b', { milestone: 'm2' }), card('core/c', verified(fx.base))]);
    const head = fx.commit();
    const res = initGoal(fx.root, { milestone: 'm1', ledger: fx.ledger });
    assert.deepEqual(JSON.parse(readFileSync(fx.ledger, 'utf8')), {
      version: 1, project: 'demo', milestone: 'm1', base: head, cards: [{ id: 'core/a', do: [] }], tracks: [], gates: [],
    });
    assert.equal(res.cards, 1);
    assert.deepEqual(readdirSync(join(fx.ledger, '..')), ['demo.json']);
    assert.throws(() => initGoal(fx.root, { milestone: 'm1', ledger: fx.ledger }), { code: 'LEDGER_EXISTS' });
    initGoal(fx.root, { milestone: 'm2', ledger: fx.ledger, force: true });
    assert.match(issuesOf(() => checkGoal(fx.root, { ledger: fx.ledger })), /core\/b\)\.do: not classified yet/);
  });

  it('rejects a missing design map, an unknown milestone and a repository without commits', () => {
    const empty = tempDir();
    assert.throws(() => initGoal(empty, { milestone: 'm1' }), { code: 'MISSING_DIR' });
    mkdirSync(join(empty, '.design-map'));
    assert.throws(() => initGoal(empty, { milestone: 'm1' }), { code: 'MISSING_FILE' });
    const fx = fixture([card('core/a')]);
    assert.throws(() => initGoal(fx.root, { milestone: 'nope', ledger: fx.ledger }), { code: 'UNKNOWN_MILESTONE' });
    assert.throws(() => initGoal(fx.root, { ledger: fx.ledger }), { code: 'MISSING_MILESTONE' });
    const noGit = fixture([card('core/a')], { noGit: true });
    assert.throws(() => initGoal(noGit.root, { milestone: 'm1', ledger: noGit.ledger }), { code: 'GIT_FAILED' });
    assert.equal(existsSync(noGit.ledger), false);
  });

  it('rejects ledgers inside any git tree, through nesting, worktree files and symlinks', () => {
    const fx = fixture([card('core/a')]);
    const other = fixture([card('core/a')]);
    const worktree = tempDir();
    writeFileSync(join(worktree, '.git'), 'gitdir: elsewhere\n');
    const outside = tempDir();
    symlinkSync(join(other.root, 'src'), join(outside, 'link'));
    for (const path of [
      join(fx.root, 'goal.json'),
      join(fx.root, 'not/yet/there/goal.json'),
      join(other.root, '.design-map/goal.json'),
      join(worktree, 'goal.json'),
      join(outside, 'link/new/goal.json'),
    ]) {
      assert.throws(() => initGoal(fx.root, { milestone: 'm1', ledger: path }), { code: 'LEDGER_IN_REPO' }, path);
      assert.throws(() => checkGoal(fx.root, { ledger: path }), { code: 'LEDGER_IN_REPO' }, path);
      assert.equal(existsSync(path), false);
    }
  });
});

describe('goal ledger invariants', () => {
  const map = mapOf([card('core/a'), card('core/b')]);
  const valid = () => ledgerOf([{ id: 'core/a', do: ['T1'] }, { id: 'core/b', external: 'vendor' }], [track('T1')]);

  it('rejects malformed shapes without crashing', () => {
    assert.deepEqual(validateLedger(valid(), map), []);
    const cases = [
      [(l) => { l.progress = 50; }, /unknown key "progress"/],
      [(l) => { l.tracks[0].wave = 1; }, /unknown key "wave"/],
      [(l) => { l.version = 2; }, /version: must be 1/],
      [(l) => { l.project = 'other'; }, /ledger is for "other"/],
      [(l) => { l.milestone = 'nope'; }, /unknown milestone "nope"/],
      [(l) => { l.base = 'HEAD'; }, /base: must be/],
      [(l) => { l.cards = null; }, /cards: must be an array/],
      [(l) => { l.cards.push(null); }, /cards\[2\]: must be an object/],
      [(l) => { l.cards[0].do = []; }, /not classified yet/],
      [(l) => { l.cards[0].do = ['T1', 'T1']; }, /duplicate IDs/],
      [(l) => { l.cards[0].do = ['T9']; }, /unknown track "T9"/],
      [(l) => { l.cards[1].external = ' '; }, /must state a reason/],
      [(l) => { l.cards[1] = { id: 'core/b', move: 'm1' }; }, /different milestone/],
      [(l) => { l.cards[1] = { id: 'core/b', move: 'm9' }; }, /unknown milestone "m9"/],
      [(l) => { l.tracks.push(track('T1')); }, /track\(T1\): duplicate ID/],
      [(l) => { l.tracks.push(track('T2')); }, /no card or gate uses it/],
      [(l) => { l.tracks[0].after = ['T9']; }, /after: unknown track "T9"/],
      [(l) => { l.tracks[0].after = ['T1']; }, /cycle T1 -> T1/],
      [(l) => { l.tracks[0].door = 'go'; }, /door: must be one of/],
      [(l) => { l.tracks[0].playbook = ''; }, /playbook: must be/],
      [(l) => { Object.assign(l.tracks[0], { harden: true, door: 'fc' }); }, /hardening requires door "fg"/],
      [(l) => { l.tracks[0].merged = 'yes'; }, /merged: must be a boolean/],
      [(l) => { l.tracks[0].pr = '12'; }, /pr: must be/],
      [(l) => { l.tracks[0].writes = ['../x']; }, /writes: must be relative/],
      [(l) => { l.gates = [{ id: 'G1', text: 'x', tracks: ['T9'], proof: null }]; }, /gate\(G1\)\.tracks: unknown track/],
    ];
    for (const [mutate, pattern] of cases) {
      const ledger = valid();
      mutate(ledger);
      assert.match(validateLedger(ledger, map).join('\n'), pattern);
    }
    for (const kind of ['hygiene', 'harden']) {
      const ledger = valid();
      ledger.tracks.push(track('T2', { kind }));
      assert.deepEqual(validateLedger(ledger, map), []);
    }
  });

  it('finds a cycle exactly when transitive closure does (500 random graphs)', () => {
    let cyclic = 0;
    for (let seed = 1; seed <= 500; seed++) {
      const r = rng(seed);
      const n = 1 + r.int(8);
      const density = r.next() * 0.4;
      const ids = Array.from({ length: n }, (_, i) => `T${i}`);
      const tracks = ids.map((id) => track(id, { after: ids.filter(() => r.next() < density) }));
      const reach = tracks.map((t) => ids.map((id) => t.after.includes(id)));
      for (let k = 0; k < n; k++) {
        for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) reach[i][j] ||= reach[i][k] && reach[k][j];
      }
      const expected = reach.some((row, i) => row[i]);
      const cycle = findCycle(tracks);
      assert.equal(cycle !== null, expected, `seed ${seed}`);
      if (!cycle) continue;
      cyclic++;
      assert.equal(cycle[0], cycle.at(-1));
      for (let i = 1; i < cycle.length; i++) {
        assert.ok(tracks.find((t) => t.id === cycle[i - 1]).after.includes(cycle[i]), `seed ${seed}`);
      }
    }
    assert.ok(cyclic > 50 && cyclic < 450, `both outcomes exercised (${cyclic})`);
  });

  it('accepts a full partition of any drifted map and rejects every broken one (400 random maps)', () => {
    const inGoal = (item) => item?.milestone === 'm1' && item.status !== 'verified';
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed);
      const random = (i) => card(`core/c${i}`, {
        milestone: r.pick(['m1', 'm1', 'm2', 'm3']), status: r.pick(['planned', 'in_progress', 'verified']),
      });
      const base = Array.from({ length: 2 + r.int(7) }, (_, i) => random(i));
      const now = base.map((item, i) => (r.next() < 0.3 ? random(i) : item));
      for (let i = r.int(3); i > 0; i--) now.push(random(now.length));
      const scope = now.filter((item) => inGoal(item) || inGoal(base.find((b) => b.id === item.id)));
      const cards = scope.map((item) => {
        if (item.milestone !== 'm1') return { id: item.id, move: item.milestone };
        if (item.status === 'verified') return { id: item.id, do: ['T1'] };
        return r.pick([{ id: item.id, do: ['T1'] }, { id: item.id, move: 'm2' }, { id: item.id, external: 'vendor' }]);
      });
      const check = (list) => validateLedger(
        ledgerOf(list, [track('T1', { kind: 'hygiene' })]), mapOf(now), mapOf(base),
      );
      assert.deepEqual(check(cards), [], `seed ${seed}`);
      if (!cards.length) continue;

      const victim = r.int(cards.length);
      const { id } = cards[victim];
      const swap = (entry) => cards.map((c, i) => (i === victim ? entry : c));
      for (const broken of [
        cards.filter((_, i) => i !== victim),
        [...cards, cards[victim]],
        [...cards, { id: 'core/unknown', do: ['T1'] }],
        swap({ id, do: ['T1'], external: 'both' }),
        swap({ id }),
        swap({ id, move: 'm1' }),
      ]) assert.notEqual(check(broken).length, 0, `seed ${seed}: ${JSON.stringify(broken)}`);
    }
  });
});

describe('goal check', () => {
  const start = () => {
    const fx = fixture([card('core/a'), card('core/b'), card('core/c')]);
    const ledger = ledgerOf(
      [{ id: 'core/a', do: ['T1'] }, { id: 'core/b', move: 'm2' }, { id: 'core/c', external: 'vendor' }],
      [track('T1', { merged: true })],
      [{ id: 'G1', text: 'Resume works end to end', tracks: ['T1'], proof: null }],
    );
    fx.save(ledger);
    return { fx, ledger, check: (options) => checkGoal(fx.root, { ledger: fx.ledger, ...options }) };
  };

  it('counts completed do cards and reports unaccounted drift since base', () => {
    const { fx, check } = start();
    assert.equal(check().cards.done, 0);
    fx.setMap([card('core/a', verified(fx.base)), card('core/b'), card('core/c')]);
    assert.equal(check().cards.done, 1);
    fx.setMap([card('core/a'), card('core/b'), card('core/c'), card('core/new')]);
    assert.match(issuesOf(check), /drift: card "core\/new" joined milestone/);
    fx.setMap([card('core/a'), card('core/b'), card('core/c', verified(fx.base))]);
    assert.match(issuesOf(check), /drift: card "core\/c" was completed/);
    fx.setMap([card('core/b'), card('core/c')]);
    assert.match(issuesOf(check), /drift: card "core\/a" was removed/);
    fx.setMap([card('core/a', { milestone: 'm3' }), card('core/b'), card('core/c')]);
    assert.match(issuesOf(check), /belongs to milestone "m3"/);
  });

  it('reports a card completed on main that the ledger never listed, until base is re-locked', () => {
    const { fx, ledger, check } = start();
    fx.save({ ...ledger, cards: ledger.cards.slice(0, 2) });
    fx.setMap([card('core/a'), card('core/b'), card('core/c', verified(fx.base))]);
    const head = fx.commit();
    assert.match(issuesOf(check), /drift: card "core\/c" was completed/);
    fx.save({ ...ledger, cards: ledger.cards.slice(0, 2), base: head });
    assert.equal(issuesOf(check), '');
  });

  it('rejects a fake base and an invalid design map', () => {
    const { fx, ledger, check } = start();
    writeJson(fx.ledger, { ...ledger, base: FAKE_SHA });
    assert.match(issuesOf(check), /base: .* is not a commit/);
    fx.save(ledger);
    fx.setMap([card('core/a', { scene: '' }), card('core/b'), card('core/c')]);
    assert.match(issuesOf(check), /scene: must not be empty/);
  });

  it('--final needs verified cards, proof on HEAD, landed moves and proven gates', () => {
    const { fx, ledger, check } = start();
    const final = () => check({ final: true });
    const before = issuesOf(final);
    assert.match(before, /card "core\/a" is planned/);
    assert.match(before, /card "core\/b" has not moved/);
    assert.match(before, /gate "G1" has no proof/);

    git(fx.root, 'checkout', '-q', '-b', 'side');
    const side = fx.commit('side work');
    git(fx.root, 'checkout', '-q', 'main');
    const finish = (sha) => fx.setMap([
      card('core/a', verified(sha)), card('core/b', { milestone: 'm2' }), card('core/c'),
    ]);
    const prove = (proof) => fx.save({ ...ledger, gates: [{ ...ledger.gates[0], proof }] });

    prove('CI run 42 passed');
    finish(side);
    assert.equal(issuesOf(check), '', 'an off-branch commit is real, so the plain check passes');
    assert.match(issuesOf(final), /is not in the history of (?:refs\/heads\/main|HEAD)/);
    // Even if checked out on the unmerged side branch, --final checks ancestry against main, not feature HEAD
    git(fx.root, 'checkout', '-q', 'side');
    assert.match(issuesOf(final), /is not in the history of refs\/heads\/main/);
    git(fx.root, 'checkout', '-q', 'main');
    finish(fx.base);
    assert.deepEqual(final().warnings, []);
    prove(side);
    assert.match(issuesOf(final), /proof \w+ of gate "G1" is not in the history of refs\/heads\/main/);
    prove(FAKE_SHA);
    assert.match(issuesOf(final), /proof deadbeef\w* of gate "G1" is not a commit/);
    prove(fx.base.slice(0, 12));
    assert.equal(issuesOf(final), '');
    prove('  ');
    assert.match(issuesOf(final), /gate "G1" has no proof/);

    // With --gh, an open PR must block final OK and contradict merged: true
    fx.save({
      ...ledger,
      tracks: [track('T1', { pr: 42, merged: true })],
      gates: [{ ...ledger.gates[0], proof: fx.base }],
    });
    const openPrGh = ([kind, sub]) => {
      if (kind === 'pr' && sub === 'view') return JSON.stringify({ state: 'OPEN' });
      if (kind === 'pr' && sub === 'list') return JSON.stringify([]);
      return JSON.stringify({});
    };
    assert.match(
      issuesOf(() => checkGoal(fx.root, { ledger: fx.ledger, final: true, gh: true, runGh: openPrGh })),
      /marked merged in ledger but GitHub reports not merged/,
    );
    fx.save({
      ...ledger,
      tracks: [track('T1', { pr: 42, merged: false })],
      gates: [{ ...ledger.gates[0], proof: fx.base }],
    });
    assert.match(
      issuesOf(() => checkGoal(fx.root, { ledger: fx.ledger, final: true, gh: true, runGh: openPrGh })),
      /PR #42 is not merged on GitHub/,
    );
  });

  it('warns on overlapping writes and GitHub mismatches without failing', () => {
    const fx = fixture([card('core/a', { issues: [7] })]);
    fx.save(ledgerOf([{ id: 'core/a', do: ['T1', 'T2'] }], [
      track('T1', { writes: ['src/core'], pr: 5 }), track('T2', { writes: ['src/core/x.rs'] }),
    ]));
    const reply = {
      pr: [{ number: 5, files: [{ path: 'src/core/y.rs' }] }, { number: 9, files: [{ path: 'src/core/x.rs' }] }],
      issue: { state: 'CLOSED', milestone: { title: 'Later' } },
    };
    const options = { ledger: fx.ledger, gh: true, runGh: ([kind]) => JSON.stringify(reply[kind]) };
    const text = checkGoal(fx.root, options).warnings.join('\n');
    assert.match(text, /tracks T1 and T2 both write src\/core/);
    assert.match(text, /track T1 writes src\/core, which open PR #9/);
    assert.match(text, /track T2 writes src\/core\/x\.rs, which open PR #9/);
    assert.doesNotMatch(text, /PR #5/);
    assert.match(text, /issue #7 has GitHub milestone "Later", expected "First"/);
    assert.match(text, /all its issues are closed/);
    const down = checkGoal(fx.root, { ...options, runGh: () => { throw new Error('offline'); } });
    assert.match(down.warnings.join('\n'), /gh pr list failed: offline/);
  });

  it('compares write scopes by path segment and glob prefix', () => {
    for (const [a, b, expected] of [
      ['src', 'src/a.rs', true], ['src/a', 'src/ab', false], ['./src/', 'src', true],
      ['src/**/*.rs', 'src/a.rs', true], ['docs', 'src', false], ['**/*.md', 'src', true],
    ]) {
      assert.equal(writesOverlap(a, b), expected, `${a} ${b}`);
      assert.equal(writesOverlap(b, a), expected, `${b} ${a}`);
    }
  });
});

describe('goal next', () => {
  it('blocks on predecessors and open dialogue, and separates work already in flight', () => {
    const fx = fixture([card('core/a', { dialogue: 'needed' }), card('core/b')]);
    fx.save(ledgerOf(
      [{ id: 'core/a', do: ['W0-1', 'T1'] }, { id: 'core/b', do: ['T2', 'T3', 'T4'] }],
      [track('W0-1'), track('T1', { after: ['W0-1'] }), track('T2'), track('T3', { pr: 3 }), track('T4', { merged: true })],
    ));
    const next = nextTracks(fx.root, { ledger: fx.ledger });
    assert.deepEqual(next.ready.map((t) => t.id), ['W0-1', 'T2']);
    assert.deepEqual(next.blocked, [{ id: 'T1', reasons: ['waiting on W0-1', 'card core/a needs dialogue'] }]);
    assert.deepEqual(next.in_flight.map((t) => t.id), ['T3']);
    assert.deepEqual(next.merged, ['T4']);
  });

  it('trusts GitHub over the ledger flag with --gh', () => {
    const fx = fixture([card('core/a')]);
    const ids = ['T1', 'T2', 'T3', 'T4', 'T5'];
    fx.save(ledgerOf([{ id: 'core/a', do: [...ids, 'N1', 'N2'] }], [
      track('T1', { pr: 1 }), track('T2', { pr: 2, merged: true }), track('T3', { merged: true }),
      track('T4', { pr: 4 }), track('T5', { pr: 5 }), track('N1', { after: ['T1'] }), track('N2', { after: ['T2'] }),
    ]));
    const states = { 1: 'MERGED', 2: 'OPEN', 4: 'CLOSED' };
    const next = nextTracks(fx.root, {
      ledger: fx.ledger, gh: true,
      runGh: (args) => {
        if (!states[args[2]]) throw new Error('not found');
        return JSON.stringify({ state: states[args[2]] });
      },
    });
    assert.deepEqual(next.merged, ['T1']);
    assert.deepEqual(next.ready.map((t) => t.id), ['N1']);
    assert.deepEqual(next.in_flight.map((t) => t.id), ['T2']);
    assert.deepEqual(next.blocked.map((t) => t.id), ['T3', 'T4', 'T5', 'N2']);
  });

  it('drains every random DAG in dependency order', () => {
    const fx = fixture([card('core/a')]);
    for (let seed = 1; seed <= 8; seed++) {
      const r = rng(seed);
      const ids = Array.from({ length: 2 + r.int(5) }, (_, i) => `T${i}`);
      const tracks = ids.map((id, i) => track(id, { after: ids.slice(0, i).filter(() => r.next() < 0.5) }));
      tracks.sort(() => r.next() - 0.5);
      for (let left = ids.length; left > 0;) {
        fx.save(ledgerOf([{ id: 'core/a', do: ids }], tracks));
        const { ready } = nextTracks(fx.root, { ledger: fx.ledger });
        assert.ok(ready.length > 0, `seed ${seed} stalled`);
        for (const { id } of ready) {
          const t = tracks.find((x) => x.id === id);
          assert.ok(t.after.every((a) => tracks.find((x) => x.id === a).merged), `seed ${seed}: ${id} too early`);
        }
        for (const { id } of ready) tracks.find((x) => x.id === id).merged = true;
        left -= ready.length;
      }
    }
  });
});

describe('goal brief', () => {
  const build = (trackOverrides = {}, gateText = 'Resume survives a restart') => {
    const fx = fixture([card('core/a', { adrs: ['0001'] }), card('core/b')], {
      entries: [{ id: 'keep-order', kind: 'decided', date: '2026-05-01', title: 'Order', now: 'Keep order.', item_ids: ['core/a'] }],
    });
    mkdirSync(join(fx.root, 'docs/decisions'), { recursive: true });
    writeFileSync(join(fx.root, 'docs/decisions/0001-order.md'), '# Order\n');
    fx.save(ledgerOf(
      [{ id: 'core/a', do: ['T1'] }, { id: 'core/b', do: ['T2'] }],
      [track('T1', { writes: ['src/core'], thread: PRIVATE.thread, ...trackOverrides }), track('T2')],
      [{ id: 'G1', text: gateText, tracks: ['T1'], proof: null }],
    ));
    const none = join(tempDir(), 'terms.txt');
    writeFileSync(none, '# nothing\n\n');
    return { fx, none, render: (blocklist = none) => renderGoalBrief('T1', { root: fx.root, ledger: fx.ledger, blocklist }) };
  };

  const routed = (overrides) => {
    const lines = build(overrides).render().split('\n');
    const block = lines.slice(0, lines.indexOf('# Track T1'));
    assert.equal(lines.filter((l) => l.startsWith('Dispatch profile:')).length, 1);
    assert.ok(block.length <= 8, 'the routing block stays compact');
    return { door: block[0], profile: block[2], body: block.slice(3).join('\n') };
  };
  const reading = (playbook) => `(read the matching playbook "${playbook}" before coding).`;

  it('routes read-only doors to the blind profile, whatever the playbook', () => {
    for (const door of ['fw', 'fc', 'fu']) {
      for (const playbook of ['feature', 'perf-issue', 'bug-fix']) {
        const { door: first, profile, body } = routed({ door, playbook });
        assert.equal(first, `Door / Playbook: invoke ${door} (read-only).`);
        assert.equal(profile, 'Dispatch profile: read-only blind');
        assert.match(body, /symptoms and evidence, with zero leading guesses[^]*Cite observed code and output[^]*zero repository edits/);
      }
    }
  });

  it('routes feature-shaped tracks to cook', () => {
    for (const playbook of ['feature', 'prototype', 'visual-parity']) {
      const { door, profile, body } = routed({ playbook });
      assert.equal(door, `Door / Playbook: invoke fg, cook, and devkit ${reading(playbook)}`);
      assert.equal(profile, 'Dispatch profile: execution-floor + cook');
      assert.match(body, /no hedging, no band-aids that hide root causes[^]*Bones first: ship runnable working slices and cut overcooking[^]*discard the obvious cliché defaults first[^]*Empirical proof is mandatory[^]*capture screenshots and inspect them visually/);
    }
  });

  it('routes performance tracks to benchmark-checklist', () => {
    for (const playbook of ['perf-issue', 'hillclimb']) {
      const { door, profile, body } = routed({ playbook });
      assert.equal(door, `Door / Playbook: invoke fg, devkit, and benchmark-checklist ${reading(playbook)}`);
      assert.equal(profile, 'Dispatch profile: execution-floor + perf');
      assert.match(body, /no band-aids or caches that hide root causes[^]*real limiter[^]*physical ceiling math \("why not 2x\?"\)[^]*Vetted before\/after empirical proof/);
    }
  });

  it('routes every other fg track to the plain execution floor, without harden or cook', () => {
    for (const playbook of ['bug-fix', 'refactor', 'custom-playbook']) {
      const { door, profile, body } = routed({ playbook });
      assert.equal(door, `Door / Playbook: invoke fg and devkit ${reading(playbook)}`);
      assert.equal(profile, 'Dispatch profile: execution-floor');
      assert.match(body, /no hedging[^]*root causes directly: no band-aids, retries, or swallowed errors[^]*Stay inside the write scope: no unrelated refactors[^]*Empirical proof is mandatory/);
      assert.doesNotMatch(`${door}\n${body}`, /harden|cook|benchmark-checklist/);
    }
  });

  it('routes hardening by flag or kind, ahead of the playbook', () => {
    for (const hardening of [{ harden: true }, { kind: 'harden' }]) {
      for (const playbook of ['feature', 'perf-issue', 'refactor']) {
        const { door, profile, body } = routed({ ...hardening, playbook });
        assert.equal(door, 'Door / Playbook: invoke fg, harden, devkit, and benchmark-checklist (no net-new features mixed in).');
        assert.equal(profile, 'Dispatch profile: execution-floor + harden');
        assert.match(body, /no hedging, no band-aids[^]*physical and algorithmic ceiling arithmetic[^]*delete production code for a net-negative LOC[^]*past fixes into property tests[^]*implicit invariants[^]*Empirical proof is mandatory/);
      }
    }
  });

  it('embeds only mapped cards with sources, gates and scope, deterministically', () => {
    const { render } = build();
    const brief = render();
    assert.equal(render(), brief);
    for (const part of [
      '.design-map/map.json', '.design-map/decisions.json` (keep-order)', 'docs/decisions/0001-order.md',
      '**G1:** Resume survives a restart', '`src/core`', 'Resume keeps order (test)',
    ]) assert.ok(brief.includes(part), part);
    assert.ok(!brief.includes('core/b'));
    assert.ok(!brief.includes(PRIVATE.thread), 'ledger thread links stay private');
  });

  it('withholds the brief on any private text or blocklisted host', () => {
    for (const secret of Object.values(PRIVATE)) {
      assert.throws(() => build({}, `Check ${secret}`).render(), (err) => {
        assert.equal(err.code, 'PRIVATE_LEAK');
        assert.ok(!err.message.includes(secret), 'the error must not repeat the secret');
        return true;
      });
    }
    const { fx, render } = build({}, 'Runs on worker-7');
    const list = join(tempDir(), 'terms.txt');
    writeFileSync(list, '# hosts\nworker-7\n');
    assert.ok(render());
    assert.throws(() => render(list), { code: 'PRIVATE_LEAK' });
    assert.throws(() => render(join(fx.root, 'missing.txt')), { code: 'MISSING_FILE' });

    const home = tempDir();
    mkdirSync(join(home, '.config/daedalus'), { recursive: true });
    writeFileSync(join(home, '.config/daedalus/private-terms.txt'), 'worker-7\n');
    const res = run(['goal', 'brief', 'T1', '--dir', fx.root, '--ledger', fx.ledger], { env: { ...process.env, HOME: home } });
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /withheld/);
  });
});

describe('goal CLI', () => {
  it('runs init, check, next and brief through the default ledger and both entries', () => {
    const fx = fixture([card('core/a')]);
    const env = { ...process.env, HOME: tempDir() };
    const goal = (...args) => run(['goal', ...args, '--dir', fx.root], { env });
    assert.equal(goal('init', '--milestone', 'm1').status, 0);
    const path = join(env.HOME, '.local/share/t3-workflow/goals/demo.json');
    const ledger = JSON.parse(readFileSync(path, 'utf8'));
    if (process.platform !== 'win32') {
      const mode = (target) => statSync(target).mode & 0o777;
      assert.deepEqual([mode(path), mode(dirname(path))], [0o600, 0o700]);
      chmodSync(path, 0o644);
      assert.equal(goal('init', '--milestone', 'm1', '--force').status, 0);
      assert.equal(mode(path), 0o600, 'reseeding tightens a ledger from an older release');
    }
    assert.equal(goal('check').status, 1);
    writeJson(path, { ...ledger, cards: [{ id: 'core/a', do: ['T1'] }], tracks: [track('T1')] });
    assert.match(goal('check').stdout, /goal OK · milestone m1 · cards 1 \(done 0\/1/);
    assert.equal(goal('check', '--final').status, 1);
    assert.equal(JSON.parse(goal('next', '--json').stdout).ready[0].id, 'T1');
    assert.match(goal('next').stdout, /Ready \(1\)\n {2}T1 · fg\/feature · core\/a/);
    assert.match(goal('brief', 'T1').stdout, /^Door \/ Playbook: invoke fg, cook, and devkit/);

    const alias = join(tempDir(), 'ddl');
    symlinkSync(BIN, alias);
    for (const entry of [SHIM, alias]) {
      const res = spawnSync(process.execPath, [entry, 'goal', 'check', '--dir', fx.root], { env, encoding: 'utf8' });
      assert.match(res.stdout, /goal OK/, entry);
    }
  });

  it('exits non-zero on typos that would weaken a gate', () => {
    for (const args of [
      ['check', '--fnal'], ['check', '--final=false'], ['check', 'final'], ['next', '--final'], ['brief'], ['nope'], [],
    ]) assert.equal(run(['goal', ...args]).status, 1, args.join(' '));
    const res = run(['goal', 'init', '--milestone', 'm1', '--dir', tempDir()]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /No \.design-map\/ directory/);
  });
});

// ---------------------------------------------------------------------------
// QA contract
// ---------------------------------------------------------------------------

const QA = '.design-map/qa';
const qaScenario = (id, cards, overrides = {}) => ({
  id, title: `Title ${id}`, cards, entry: 'cli', tier: 'offline', lane: 'mac', core: false, input: {}, expect: 'exit 0', ...overrides,
});
/** Adopt QA with one signer, whose key and receipts live under a temporary home. Returns a signed run. */
function adoptQa(fx, scenarios) {
  const home = process.env.HOME;
  process.env.HOME = tempDir();
  after(() => { process.env.HOME = home; });
  const runner = `const r=JSON.parse(require('fs').readFileSync(0,'utf8'));for(const s of r.scenarios)console.log(JSON.stringify({id:s.id,outcome:process.env.QA_OUTCOME??'pass'}))`;
  const config = {
    version: 1, lanes: { mac: { proof: 'signed', runner: [process.execPath, '-e', runner] } }, signers: [], release_cap: 3, grandfathered: [],
  };
  const save = (list) => writeJson(join(fx.root, QA, 'features/steps.json'), { name: 'Steps', reach: ['demo'], scenarios: list });
  writeJson(join(fx.root, QA, 'config.json'), config);
  save(scenarios);
  const { path: key, signer } = createSigner(fx.root, 'host');
  writeJson(join(fx.root, QA, 'config.json'), { ...config, signers: [signer] });
  return { save, run: (options) => runQa(fx.root, { scope: 'full', sign: 'host', key, ...options }) };
}

describe('QA integration', () => {
  /** One finished card with an offline, a live core and a live non-core scenario, and a ledger that is otherwise final. */
  function finished() {
    const fx = fixture([card('core/a', { live_paths: ['src/a'] }), card('core/b', { milestone: 'm2', live_paths: ['src/b'] })]);
    for (const name of ['a', 'b']) {
      mkdirSync(join(fx.root, 'src', name));
      writeFileSync(join(fx.root, 'src', name, 'index.mjs'), 'export const v = 1;\n');
    }
    const qa = adoptQa(fx, [
      qaScenario('steps.main', ['core/a']), qaScenario('other.main', ['core/b']),
      qaScenario('steps.live', ['core/a'], { tier: 'live', core: true }), qaScenario('steps.extra', ['core/a'], { tier: 'live' }),
    ]);
    fx.setMap([card('core/a', { live_paths: ['src/a'], ...verified(fx.base) }), card('core/b', { milestone: 'm2', live_paths: ['src/b'] })]);
    fx.commit('adopt qa');
    fx.save(ledgerOf([{ id: 'core/a', do: ['T1'] }], [track('T1', { merged: true })], [{ id: 'G1', text: 'Works', tracks: ['T1'], proof: 'seen' }]));
    return { ...fx, ...qa, issues: (options) => issuesOf(() => checkGoal(fx.root, { ledger: fx.ledger, final: true, ...options })) };
  }

  it('needs release receipts for --final only, and carries them over unrelated commits', async () => {
    const fx = finished();
    checkGoal(fx.root, { ledger: fx.ledger });
    assert.match(fx.issues(), /"steps\.main" \[mac\] has no valid receipt[\s\S]*"other\.main"[\s\S]*"steps\.live"/);
    await fx.run();
    assert.match(fx.issues(), /^final: QA scenario "steps\.live" \[mac\] has no valid receipt \(live\)$/);
    await fx.run({ scope: 'release', authorizeLive: true });
    assert.equal(fx.issues(), '');
    writeFileSync(join(fx.root, 'NOTES.md'), 'docs\n');
    fx.commit();
    assert.equal(fx.issues(), '');
    writeFileSync(join(fx.root, 'src/a/index.mjs'), 'export const a = 2;\n');
    fx.commit();
    const stale = fx.issues();
    assert.match(stale, /"steps\.main" \[mac\] has only a stale receipt .*touched:core\/a/);
    assert.match(stale, /"steps\.live"/);
    assert.doesNotMatch(stale, /other\.main/);
  });

  it('accepts nothing but PASS, and reads commit comments only with gh', async () => {
    const fx = finished();
    process.env.QA_OUTCOME = 'blocked';
    try {
      await fx.run({ scope: 'release', authorizeLive: true });
    } finally {
      delete process.env.QA_OUTCOME;
    }
    assert.match(fx.issues(), /"steps\.main" \[mac\] is BLOCKED at [0-9a-f]{12}, not PASS/);
    const calls = [];
    fx.issues({ gh: true, runGh: (args) => { calls.push(args.at(-1)); return '[]'; } });
    assert.ok(calls.some((c) => /^repos\/org\/demo\/comments\?/.test(c)));
  });

  it('needs receipts when only the final commit has adopted QA', () => {
    const fx = finished();
    git(fx.root, 'checkout', '-q', '-b', 'old');
    rmSync(join(fx.root, QA), { recursive: true });
    fx.commit();
    assert.match(fx.issues(), /"steps\.main" \[mac\] has no valid receipt/);
  });

  it('lists linked scenarios and the co-ship rule in a brief, and nothing without a contract', () => {
    const plain = fixture([card('core/a')]);
    plain.save(ledgerOf([{ id: 'core/a', do: ['T1'] }], [track('T1')]));
    assert.doesNotMatch(renderGoalBrief('T1', { root: plain.root, ledger: plain.ledger }), /QA scenarios/);

    const fx = fixture([card('core/a'), card('core/b')]);
    const qa = adoptQa(fx, [qaScenario('steps.main', ['core/a'], { core: true }), qaScenario('other.main', ['core/b'])]);
    fx.save(ledgerOf([{ id: 'core/a', do: ['T1', 'R1'] }, { id: 'core/b', do: ['T1'] }], [track('T1'), track('R1', { door: 'fc' })]));
    const brief = (id) => renderGoalBrief(id, { root: fx.root, ledger: fx.ledger });
    assert.match(brief('R1'), /`steps\.main` \(offline, lane `mac`, core\) in `\.design-map\/qa\/features\/steps\.json`/);
    assert.doesNotMatch(brief('R1'), /other\.main|Co-ship rule/);
    assert.match(brief('T1'), /other\.main[\s\S]*Co-ship rule/);
    qa.save([qaScenario('other.main', ['core/b'])]);
    assert.match(brief('R1'), /No scenario links these cards yet/);
  });
});
