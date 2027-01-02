import { strict as assert } from 'node:assert';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXCLUSION_NOTE, contractEdits, evaluateAudit, formatPacket, nextAudit, openAudit, packetAudit, recordAudit,
} from '../src/audit.mjs';
import { createSigner } from '../src/qa-cli.mjs';
import { runQa } from '../src/qa-run.mjs';
import { DEFAULT_POLICY } from '../src/schema.mjs';

const BIN = fileURLToPath(new URL('../bin/daedalus.mjs', import.meta.url));
const SHA = 'deadbeef'.repeat(5);
const MODELS = { O: 'claudeAgent/claude-opus-5-6', A: 'codex/gpt-6.3-astra', Z: 'antigravity/gemini-4-neon' };

const temps = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'audit-test-')));
  temps.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// In-memory loop
// ---------------------------------------------------------------------------

const stateOf = (overrides = {}) => ({
  version: 1, project: 'demo', milestone: 'm1', loop: 'loop', opened_at: '2026-05-01T00:00:00.000Z', max: 20, sha: SHA, base: SHA,
  ledger: { path: '/nowhere/demo.json', sha256: 'x' }, baseline: { gh: false, warnings: [] },
  scope: { cards: [{ id: 'core/a', plan: 'do' }, { id: 'core/b', plan: 'do' }], gates: [{ id: 'G1', text: 'Works' }] },
  cards: ['core/a', 'core/b'], requirements: ['core/a.done_when[0]', 'core/b.done_when[0]', 'G1'],
  contract_edits: [], passes: [], refills: [], omissions: [], adjudications: [],
  ...overrides,
});

const raw = (title = 'Order lost', overrides = {}) => ({
  ref: 'core/a', location: 'src/index.mjs#resume', title, expected: 'Order kept', observed: 'Order lost', recheck: 'npm test', ...overrides,
});
const allRefs = (state) => [
  ...state.scope.cards.map((c) => c.id), ...state.scope.gates.map((g) => g.id), ...state.contract_edits.map((e) => e.id),
];

let serial = 0;
function pass(state, wave, seat, findings = [], overrides = {}) {
  const refs = seat === 'Z' ? ['journey:first-run'] : allRefs(state);
  return {
    type: 'pass', wave, seat, task_id: `task-${++serial}`, sha: state.sha, model: MODELS[seat[0]],
    coverage: refs.map((ref) => ({ ref, cite: 'src/index.mjs:1', checked: 'Read it' })), findings, ...overrides,
  };
}
const confirm = (candidates, overrides = {}) => ({
  candidates, status: 'confirmed', bucket: 'unmet-or-defect', core: true, root_cause: `cause ${candidates[0]}`,
  requirement: 'core/a.done_when[0]', recheck: 'Reproduced', ...overrides,
});
const adjudication = (state, wave, verdicts, overrides = {}) => ({
  type: 'adjudication', wave, phase: 'during', task_id: `judge-${++serial}`, sha: state.sha, verdicts, ...overrides,
});
const open = (state) => evaluateAudit(state).current?.open.map((s) => s.seat) ?? null;

/** Fill the current wave. `found` maps a seat to how many distinct core defects it reports. */
function runWave(state, found = {}) {
  const { current } = evaluateAudit(state);
  if (!current) return evaluateAudit(state);
  const { wave } = current;
  const ids = [];
  for (const { seat } of current.open) {
    const n = found[seat] ?? 0;
    state.passes.push(pass(state, wave, seat, Array.from({ length: n }, (_, i) => raw(`Defect ${i}`))));
    for (let i = 1; i <= n; i++) ids.push(`${wave}:${seat}:${i}`);
  }
  if (ids.length) state.adjudications.push(adjudication(state, wave, ids.map((id) => confirm([id]))));
  return evaluateAudit(state);
}

function throwsCode(fn, code, pattern = /./) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, code, err.stack);
    assert.match(err.message, pattern);
    return true;
  });
}
const withDeparture = (overrides) => confirm(['1:O-L1:1'], {
  bucket: 'better-departure', core: false, weakens_contract: false,
  behavior_invariant_proof: {
    behavior: 'same output', defaults: 'same flags', external_contract: 'same API', scope: 'same', policy: 'same',
  },
  improvement_proof: { metric: 'lines', before: 120, after: 40, regression_check: 'suite green' },
  ...overrides,
});

function permutations(list) {
  if (list.length < 2) return [list];
  return list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest]));
}

describe('wave scheduler', () => {
  it('runs the two fixed waves, then sizes waves by what the last one found', () => {
    const state = stateOf();
    assert.deepEqual(open(state), ['O-L1', 'A-L2', 'A-L3', 'O-L4']);
    runWave(state, { 'O-L1': 1 });
    assert.deepEqual(open(state), ['A-L1', 'O-L2', 'O-L3', 'A-L4']);
    runWave(state, { 'A-L1': 3 });
    assert.equal(open(state).length, 4, 'three new core drifts keep the wave wide');
    runWave(state, { 'O-L1': 2 });
    const narrow = open(state);
    assert.deepEqual(narrow.map((s) => s[0]).sort(), ['A', 'O']);
    runWave(state, { [narrow[0]]: 1 });
    assert.notDeepEqual(open(state).map((s) => s.slice(2)), narrow.map((s) => s.slice(2)), 'lenses rotate');
  });

  it('caps a wave to the budget and keeps a zoom-out slot only while convergence is reachable', () => {
    const small = stateOf({ max: 3 });
    assert.equal(open(small).length, 3);
    // 7 passes: wave 1 uses 4, and 2 of the remaining 3 could still converge.
    const seven = stateOf({ max: 7 });
    runWave(seven, { 'O-L1': 1 });
    assert.equal(open(seven).length, 2);
    runWave(seven);
    assert.deepEqual(open(seven), ['Z']);
    // 6 passes: one clean pass cannot converge, so both slots do real auditing.
    const six = stateOf({ max: 6 });
    runWave(six, { 'O-L1': 1 });
    assert.equal(open(six).length, 2);
  });

  it('never exceeds the budget, repeats a seat in a wave, or converges without every floor (random loops)', () => {
    let converged = 0;
    for (let seed = 1; seed <= 300; seed++) {
      let x = seed * 7919;
      const rand = (n) => { x = (x * 48271) % 2147483647; return x % n; };
      const state = stateOf({ max: 1 + rand(24) });
      let live = evaluateAudit(state);
      for (let guard = 0; live.status === 'active'; guard++) {
        assert.ok(guard < 30, 'terminates');
        const { seats, wave } = live.current;
        assert.equal(new Set(seats.map((s) => s.seat)).size, seats.length);
        if (rand(5) === 0) {
          state.omissions.push({ wave, seat: seats[0].seat, reason: 'unavailable' });
          live = runWave(state);
        } else live = runWave(state, rand(3) === 0 ? { [seats[rand(seats.length)].seat]: 1 + rand(4) } : {});
        assert.ok(live.used <= state.max, `seed ${seed}`);
      }
      assert.ok(live.waves.filter((w) => w.kind === 'zoom-out' && w.passes).length <= 1);
      if (live.status !== 'converged') continue;
      converged++;
      assert.ok(live.zoom_out_spent && live.streak >= 2 && live.lenses.length === 4, `seed ${seed}`);
    }
    assert.ok(converged > 20 && converged < 280, `both outcomes exercised (${converged})`);
  });
});

describe('atomic wave convergence', () => {
  it('judges a mixed wave the same way for every arrival order and never early', () => {
    const base = stateOf();
    const passes = [
      pass(base, 1, 'O-L1'), pass(base, 1, 'A-L2'), pass(base, 1, 'A-L3'), pass(base, 1, 'O-L4', [raw()]),
    ];
    for (const order of permutations(passes)) {
      const state = stateOf();
      for (const p of order) {
        state.passes.push(p);
        const live = evaluateAudit(state);
        assert.equal(live.streak, 0, 'clean passes earn nothing before the wave settles');
        assert.equal(live.wave, 1);
      }
      state.adjudications.push(adjudication(state, 1, [confirm(['1:O-L4:1'])]));
      const live = evaluateAudit(state);
      assert.deepEqual([live.wave, live.streak, live.waves[0].new_core], [2, 0, 1]);
      assert.equal(live.current.kind, 'normal');
    }
  });

  it('counts one defect reported by four passes as one new core drift', () => {
    const separate = (ids) => ids.map((id) => confirm([id], { root_cause: 'resume reads stale order' }));
    const merged = (ids) => [confirm(ids, { root_cause: 'resume reads stale order' })];
    for (const verdicts of [separate, merged]) {
      const state = stateOf();
      const seats = ['O-L1', 'A-L2', 'A-L3', 'O-L4'];
      for (const s of seats) state.passes.push(pass(state, 1, s, [raw()]));
      state.adjudications.push(adjudication(state, 1, verdicts(seats.map((s) => `1:${s}:1`))));
      const live = evaluateAudit(state);
      assert.deepEqual([live.waves[0].new_core, live.streak, live.findings.length], [1, 0, 1]);
      assert.equal(live.findings[0].candidates.length, 4);
    }
  });

  it('does not reset on a known defect, a minor one, or a rejected one', () => {
    const state = stateOf();
    runWave(state, { 'O-L1': 1 });
    for (const s of open(state)) state.passes.push(pass(state, 2, s, s === 'A-L4' ? [] : [raw()]));
    state.adjudications.push(adjudication(state, 2, [
      { candidates: ['2:A-L1:1'], status: 'duplicate', duplicate_of: 'D01' },
      { candidates: ['2:O-L2:1'], status: 'rejected', reason: 'decision-backed', cite: 'decision:d1' },
      confirm(['2:O-L3:1'], { core: false, minor_reason: 'Log wording only' }),
    ]));
    const live = evaluateAudit(state);
    assert.deepEqual([live.waves[1].new_core, live.streak], [0, 4]);
  });

  it('resets on an omitted seat and on incomplete coverage', () => {
    const omitted = stateOf();
    omitted.omissions.push({ wave: 1, seat: 'A-L3', reason: 'provider down twice' });
    const a = runWave(omitted);
    assert.deepEqual([a.streak, a.counts.passes, a.used, a.lenses], [0, 3, 4, ['L1', 'L2', 'L4']]);
    assert.equal(a.current.kind, 'normal');

    const gap = stateOf();
    for (const s of open(gap)) {
      gap.passes.push(pass(gap, 1, s, [], { coverage: [{ ref: 'core/a', cite: 'src/a.mjs:1', checked: 'ok' }] }));
    }
    const b = evaluateAudit(gap);
    assert.deepEqual([b.streak, b.waves[0].uncovered], [0, ['core/b', 'G1']]);
  });

  it('requires a Decisions wave to cover every contract edit', () => {
    const state = stateOf({ contract_edits: [{ id: 'contract:core/a', change: 'edited', may_weaken: true, fields: {} }] });
    for (const s of open(state)) {
      const p = pass(state, 1, s);
      p.coverage = p.coverage.filter((c) => !c.ref.startsWith('contract:'));
      state.passes.push(p);
    }
    assert.deepEqual(evaluateAudit(state).waves[0].uncovered, ['contract:core/a']);
  });

  it('counts defects merged before the wave settles once', () => {
    const state = stateOf();
    for (const s of open(state)) state.passes.push(pass(state, 1, s, [raw()]));
    state.adjudications.push(
      adjudication(state, 1, ['O-L1', 'A-L2', 'A-L3'].map((s) => confirm([`1:${s}:1`]))),
      adjudication(state, 1, [
        { update: 'D02', status: 'duplicate', duplicate_of: 'D01' }, { update: 'D03', status: 'duplicate', duplicate_of: 'D01' },
        { candidates: ['1:O-L4:1'], status: 'duplicate', duplicate_of: 'D01' },
      ]),
    );
    assert.equal(evaluateAudit(state).waves[0].new_core, 1);
  });

  it('keeps look-alike causes on other items apart, even after an earlier one was rejected', () => {
    const state = stateOf();
    runWave(state, { 'O-L1': 1 });
    const cause = evaluateAudit(state).findings[0].root_cause;
    state.adjudications.push(adjudication(state, 2, [{ update: 'D01', status: 'rejected', reason: 'not-reproduced', cite: 'cmd: npm test' }]));
    runWave(state);
    state.passes.push(pass(state, 3, 'Z', [raw('b', { ref: 'core/b' }), raw('path /foo'), raw('path /Foo'), raw('spaced')]));
    state.adjudications.push(adjudication(state, 3, [
      confirm(['3:Z:1'], { root_cause: cause }), confirm(['3:Z:2'], { root_cause: 'drops /foo' }), confirm(['3:Z:3'], { root_cause: 'drops /Foo' }),
      confirm(['3:Z:4'], { root_cause: 'drops  /Foo' }),
    ]));
    const live = evaluateAudit(state);
    assert.deepEqual([live.waves[2].new_core, live.status, live.streak], [4, 'active', 0]);
  });

  it('does not add up two partial Decisions passes', () => {
    const edit = (id) => ({ id: `contract:${id}`, change: 'edited', may_weaken: false, fields: {} });
    const state = stateOf({ contract_edits: [edit('core/a'), edit('core/b')] });
    for (const skip of ['contract:core/b', 'contract:core/a']) {
      const { wave, current } = evaluateAudit(state);
      for (const { seat } of current.open) {
        const p = pass(state, wave, seat);
        p.coverage = p.coverage.filter((c) => c.ref !== skip);
        state.passes.push(p);
      }
    }
    assert.deepEqual(evaluateAudit(state).lenses, ['L1', 'L2', 'L3']);
  });

  it('counts an update that swaps in another root cause as new', () => {
    const state = stateOf();
    runWave(state, { 'O-L1': 1 });
    const { candidates, ...swap } = confirm(['x'], { update: 'D01', root_cause: 'something else' });
    state.adjudications.push(adjudication(state, 2, [swap]));
    const live = runWave(state);
    assert.deepEqual([live.waves[1].new_core, live.streak], [1, 0]);
  });

  it('never converges while a contract edit was never seen by a Decisions seat', () => {
    const state = stateOf({ contract_edits: [{ id: 'contract:core/a', change: 'edited', may_weaken: true, fields: {} }] });
    let live = evaluateAudit(state);
    while (live.current) {
      for (const { seat } of live.current.open) {
        const p = pass(state, live.wave, seat);
        if (seat.endsWith('L4')) p.coverage = p.coverage.filter((c) => !c.ref.startsWith('contract:'));
        state.passes.push(p);
      }
      live = evaluateAudit(state);
    }
    assert.deepEqual([live.status, live.lenses], ['exhausted', ['L1', 'L2', 'L3']]);
  });

  it('needs both model families in the streak and all four lenses before a candidate', () => {
    // Wave 1 loses both astra seats, so L2 and L3 have never run.
    const state = stateOf();
    state.omissions.push({ wave: 1, seat: 'A-L2', reason: 'down' }, { wave: 1, seat: 'A-L3', reason: 'down' });
    runWave(state);
    state.omissions.push({ wave: 2, seat: 'O-L2', reason: 'down' }, { wave: 2, seat: 'O-L3', reason: 'down' });
    runWave(state);
    assert.deepEqual(open(state), ['O-L2', 'A-L3'], 'lenses that never ran go first');
    assert.equal(runWave(state).current.kind, 'zoom-out');

    // One family alone never makes a candidate, however long its streak.
    const solo = stateOf({ max: 5 });
    runWave(solo, { 'O-L1': 1 });
    const last = runWave(solo);
    assert.deepEqual([last.streak, last.status], [1, 'exhausted']);
  });
});

describe('zoom-out and stop status', () => {
  it('runs once on the first candidate and converges when it finds nothing', () => {
    const state = stateOf({ max: 10 });
    assert.equal(runWave(state).status, 'active');
    assert.deepEqual(open(state), ['Z']);
    const live = runWave(state);
    assert.deepEqual([live.status, live.counts.passes, live.zoom_out_spent], ['converged', 5, true]);
    assert.equal(live.current, null);
  });

  it('resets on a zoom-out drift and converges later without a second zoom-out', () => {
    const state = stateOf({ max: 10 });
    runWave(state);
    const hit = runWave(state, { Z: 1 });
    assert.deepEqual([hit.streak, hit.zoom_out_spent, hit.status], [0, true, 'active']);
    assert.deepEqual(open(state), ['A-L1', 'O-L2', 'O-L3', 'A-L4']);
    const live = runWave(state);
    assert.equal(live.status, 'converged');
    assert.deepEqual(live.waves.map((w) => w.kind), ['normal', 'zoom-out', 'normal']);
  });

  it('never reports converged when the budget runs out', () => {
    const four = runWave(stateOf({ max: 4 }));
    assert.equal(four.status, 'candidate-unconfirmed');
    const five = stateOf({ max: 5 });
    runWave(five);
    assert.equal(runWave(five, { Z: 1 }).status, 'exhausted');
    const six = stateOf({ max: 6 });
    runWave(six, { 'O-L1': 1 });
    assert.equal(runWave(six).status, 'candidate-unconfirmed');
  });

  it('does not spend the zoom-out when its only session was omitted', () => {
    const state = stateOf();
    runWave(state);
    state.omissions.push({ wave: 2, seat: 'Z', reason: 'no provider' });
    const live = evaluateAudit(state);
    assert.deepEqual([live.zoom_out_spent, live.streak, live.status], [false, 0, 'active']);
  });

  it('accepts an opus zoom-out only with a stated reason', () => {
    const state = stateOf();
    runWave(state);
    const z = pass(state, 2, 'Z', [], { model: MODELS.O });
    throwsCode(() => evaluateAudit({ ...state, passes: [...state.passes, z] }), 'AUDIT_INVALID', /fallback_reason/);
    const fake = pass(state, 2, 'Z', [], { coverage: [{ ref: 'missing/card', cite: 'src/a.mjs:1', checked: 'ok' }] });
    throwsCode(() => evaluateAudit({ ...state, passes: [...state.passes, fake] }), 'AUDIT_INVALID', /unknown ref/);
    z.fallback_reason = 'neon is not authenticated';
    assert.equal(evaluateAudit({ ...state, passes: [...state.passes, z] }).status, 'converged');
  });

  it('keeps unverified items out of the buckets and reopens when one is confirmed after the stop', () => {
    const state = stateOf({ max: 12 });
    for (const s of open(state)) state.passes.push(pass(state, 1, s, s === 'A-L2' ? [raw()] : []));
    const forced = adjudication(state, 1, [{ candidates: ['1:A-L2:1'], status: 'unverified', reason: 'x', bucket: 'intent-drift' }]);
    throwsCode(() => evaluateAudit({ ...state, adjudications: [forced] }), 'AUDIT_INVALID', /outside the three buckets/);
    state.adjudications.push(adjudication(state, 1, [{ candidates: ['1:A-L2:1'], status: 'unverified', reason: 'Needs a live account' }]));
    assert.equal(runWave(state).status, 'converged-with-unverified');

    const { candidates, ...late } = confirm(['1:A-L2:1']);
    state.adjudications.push(adjudication(state, 3, [{ ...late, update: candidates[0] }], { phase: 'before' }));
    const live = evaluateAudit(state);
    assert.deepEqual([live.status, live.streak, live.wave], ['active', 0, 3]);
    assert.equal(live.findings[0].id, 'D01');
    assert.equal(runWave(state).status, 'converged');
  });

  it('reopens when a finding rejected after the stop is confirmed again', () => {
    const state = stateOf();
    runWave(state, { 'O-L1': 1 });
    runWave(state);
    assert.equal(runWave(state).status, 'converged');
    const after = (v) => state.adjudications.push(adjudication(state, 4, [{ update: 'D01', ...v }], { phase: 'before' }));
    after({ status: 'rejected', reason: 'not-reproduced', cite: 'cmd: npm test' });
    assert.equal(evaluateAudit(state).status, 'converged');
    const { candidates, ...again } = confirm(['x'], { root_cause: 'cause 1:O-L1:1' });
    after(again);
    const live = evaluateAudit(state);
    assert.deepEqual([live.status, live.streak], ['active', 0]);
  });

  it('does not restore a streak by rejecting a confirmed finding', () => {
    const state = stateOf();
    runWave(state, { 'O-L1': 1 });
    state.adjudications.push(adjudication(state, 2, [{ update: 'D01', status: 'rejected', reason: 'not-reproduced', cite: 'cmd: npm test' }]));
    const live = evaluateAudit(state);
    assert.deepEqual([live.streak, live.findings[0].status], [0, 'rejected']);
    assert.equal(live.current.exclusions.length, 1, 'every seat of a wave sees the list frozen at its start');
    runWave(state, { 'A-L1': 1 });
    assert.deepEqual(evaluateAudit(state).current.exclusions.map((e) => e.slice(0, 3)), ['D02']);
  });
});

describe('receipts', () => {
  const withPass = (overrides, state = stateOf()) => () => {
    evaluateAudit({ ...state, passes: [pass(state, 1, 'O-L1', [], overrides)] });
  };

  it('rejects reused sessions, wrong commits, wrong models and empty coverage', () => {
    const state = stateOf();
    const first = pass(state, 1, 'O-L1');
    const again = pass(state, 1, 'A-L2', [], { task_id: first.task_id });
    throwsCode(() => evaluateAudit({ ...state, passes: [first, again] }), 'DUPLICATE_TASK');
    throwsCode(withPass({ sha: 'a'.repeat(40) }), 'SHA_MISMATCH');
    throwsCode(withPass({ sha: undefined }), 'SHA_MISMATCH');
    throwsCode(withPass({ task_id: 'session-1#item-2' }), 'AUDIT_INVALID', /one bare session ID/);
    throwsCode(withPass({ model: MODELS.A }), 'AUDIT_INVALID', /needs the opus family/);
    for (const model of ['opus-astra', 'not-opus', 'codex/claude-opus-5-6']) {
      throwsCode(withPass({ model }), 'AUDIT_INVALID', /needs the opus family/);
    }
    throwsCode(withPass({ coverage: [] }), 'AUDIT_INVALID', /coverage must cite/);
    throwsCode(withPass({ coverage: [{ ref: 'core/a', cite: 'looks fine', checked: 'ok' }] }), 'AUDIT_INVALID', /cite must be/);
    throwsCode(withPass({ coverage: [{ ref: 'core/zzz', cite: 'src/a:1', checked: 'ok' }] }), 'AUDIT_INVALID', /unknown ref/);
    throwsCode(withPass({ findings: undefined }), 'AUDIT_INVALID', /findings must be an array/);
    throwsCode(withPass({ streak: 9 }), 'AUDIT_INVALID', /unknown key "streak"/);
    throwsCode(withPass({ findings: [raw('x', { location: 'src/a.mjs#f severity=high' })] }), 'AUDIT_INVALID', /location must be/);
  });

  it('rejects a seat that was not scheduled, filled twice, or recorded for another wave', () => {
    const state = stateOf();
    throwsCode(() => evaluateAudit({ ...state, passes: [pass(state, 1, 'A-L1')] }), 'AUDIT_INVALID', /no such seat/);
    throwsCode(() => evaluateAudit({ ...state, passes: [pass(state, 1, 'O-L1'), pass(state, 1, 'O-L1')] }), 'AUDIT_INVALID', /already filled/);
    throwsCode(() => evaluateAudit({ ...state, passes: [pass(state, 2, 'A-L1')] }), 'AUDIT_INVALID', /wave 2 is not open/);
  });

  it('keeps adjudicators and refills out of the pass count and the streak', () => {
    const state = stateOf();
    state.refills.push({ type: 'refill', wave: 1, seat: 'O-L1', task_id: 'dead-1', sha: SHA, reason: 'timed out' });
    const live = runWave(state);
    assert.deepEqual([live.counts.passes, live.counts.refills, live.counts.task_ids, live.used, live.streak], [4, 1, 4, 4, 4]);
    const found = stateOf();
    const judged = runWave(found, { 'O-L1': 1 });
    assert.deepEqual([judged.counts.passes, judged.counts.adjudicators, judged.used], [4, 1, 4]);

    const revived = stateOf({ refills: state.refills });
    revived.passes.push(pass(revived, 1, 'O-L1', [], { task_id: 'dead-1' }));
    throwsCode(() => evaluateAudit(revived), 'DUPLICATE_TASK');
    found.adjudications[0].task_id = found.passes[0].task_id;
    throwsCode(() => evaluateAudit(found), 'DUPLICATE_TASK', /cannot adjudicate/);
  });

  it('refuses stored counters', () => {
    throwsCode(() => evaluateAudit({ ...stateOf(), streak: 99 }), 'AUDIT_INVALID', /unknown key "streak"/);
    throwsCode(() => evaluateAudit({ ...stateOf(), status: 'converged' }), 'AUDIT_INVALID', /unknown key "status"/);
  });
});

describe('bucket guardrails', () => {
  const judge = (verdict, overrides, report = raw()) => {
    const state = stateOf(overrides);
    state.passes.push(pass(state, 1, 'O-L1', [report]));
    state.adjudications.push(adjudication(state, 1, [verdict]));
    return evaluateAudit(state).findings[0];
  };

  it('needs a recorded requirement and the adjudicator\'s own recheck for unmet-or-defect', () => {
    assert.equal(judge(confirm(['1:O-L1:1'])).id, 'D01');
    for (const [overrides, pattern] of [
      [{ requirement: undefined }, /not a recorded requirement/],
      [{ requirement: 'core/a.done_when[7]' }, /not a recorded requirement/],
      [{ recheck: undefined }, /own recheck or citation/],
      [{ core: undefined }, /core must be true or false/],
      [{ core: false }, /minor_reason/],
      [{ bucket: 'bug' }, /needs one bucket/],
      [{ votes: 4 }, /unknown key "votes"/],
    ]) throwsCode(() => judge(confirm(['1:O-L1:1'], overrides)), 'AUDIT_INVALID', pattern);
  });

  it('rejects a better-departure that weakens the contract or lacks proof', () => {
    assert.equal(judge(withDeparture()).bucket, 'better-departure');
    for (const [before, after] of [['.9', '.09'], ['1.20.3', '1.2.3'], [10, 9]]) {
      const improvement_proof = { metric: 'seconds', before, after, regression_check: 'suite green' };
      assert.equal(judge(withDeparture({ improvement_proof })).bucket, 'better-departure');
    }
    const complete = withDeparture();
    for (const [overrides, pattern] of [
      [{ weakens_contract: true }, /weakens_contract: false/],
      [{ weakens_contract: undefined }, /weakens_contract: false/],
      [{ behavior_invariant_proof: undefined }, /behavior_invariant_proof/],
      [{ behavior_invariant_proof: { ...complete.behavior_invariant_proof, defaults: '' } }, /behavior_invariant_proof/],
      [{ improvement_proof: undefined }, /improvement_proof/],
      [{ improvement_proof: { ...complete.improvement_proof, after: '120.0' } }, /improvement_proof/],
      [{ improvement_proof: { metric: {}, before: 2, after: 1, regression_check: false } }, /improvement_proof/],
      [{ improvement_proof: { ...complete.improvement_proof, before: 'slow', after: 'fast' } }, /improvement_proof/],
      [{ core: true }, /core must be false/],
    ]) throwsCode(() => judge(withDeparture(overrides)), 'DEPARTURE_REJECTED', pattern);
  });

  it('refuses a better-departure on a card whose done_when was reworded, whatever the receipt claims', () => {
    const contract_edits = contractEdits(
      { map: { items: [{ id: 'core/a', done_when: ['Strict (test)'] }] }, decisions: { entries: [] } },
      { map: { items: [{ id: 'core/a', done_when: ['Loose (test)'] }] }, decisions: { entries: [] } },
    );
    throwsCode(() => judge(withDeparture(), { contract_edits }), 'DEPARTURE_REJECTED', /contract:core\/a/);
    const elsewhere = { ref: 'core/b', requirement: 'core/b.done_when[0]' };
    throwsCode(() => judge(withDeparture(elsewhere), { contract_edits }), 'DEPARTURE_REJECTED', /contract:core\/a/);
    assert.equal(judge(withDeparture(elsewhere), { contract_edits }, raw('b', { ref: 'core/b' })).ref, 'core/b');
  });

  it('ignores an update that names nothing', () => {
    throwsCode(() => judge({ update: null, status: 'rejected', reason: 'external', cite: 'x' }), 'AUDIT_INVALID', /no finding/);
  });

  it('compares contracts by content and keeps card and decision IDs apart', () => {
    const tree = (line, entry) => ({ map: { items: [{ id: 'decision/d1', decision_lines: [line] }] }, decisions: { entries: [entry] } });
    const before = tree({ name: 'n', line: 'l' }, { id: 'd1', now: 'x', date: '2026-01-01' });
    assert.deepEqual(contractEdits(before, tree({ line: 'l', name: 'n' }, { now: 'x', date: '2026-01-01', id: 'd1' })), []);
    const edits = contractEdits(before, tree({ name: 'n', line: 'm' }, { id: 'd1', now: 'x', date: '2026-02-02' }));
    assert.deepEqual(edits.map((e) => [e.id, e.may_weaken]), [['contract:decision/d1', true], ['contract:decision:d1', false]]);
  });

  it('finds a weakened card folded into a clean departure, listed or merged later', () => {
    const contract_edits = [{ id: 'contract:core/b', change: 'edited', may_weaken: true, fields: {} }];
    const build = (verdicts) => {
      const state = stateOf({ contract_edits });
      state.passes.push(pass(state, 1, 'O-L1', [raw(), raw('b', { ref: 'core/b' })]));
      state.adjudications.push(adjudication(state, 1, verdicts));
      return () => evaluateAudit(state);
    };
    throwsCode(build([withDeparture({ candidates: ['1:O-L1:1', '1:O-L1:2'] })]), 'DEPARTURE_REJECTED', /core\/b/);
    throwsCode(build([withDeparture(), { candidates: ['1:O-L1:2'], status: 'duplicate', duplicate_of: 'D01' }]), 'DEPARTURE_REJECTED', /core\/b/);
  });

  it('makes intent-drift carry its question', () => {
    const drift = { bucket: 'intent-drift', requirement: undefined };
    throwsCode(() => judge(confirm(['1:O-L1:1'], drift)), 'AUDIT_INVALID', /question/);
    assert.equal(judge(confirm(['1:O-L1:1'], { ...drift, question: 'Keep it?' })).bucket, 'intent-drift');
  });
});

// ---------------------------------------------------------------------------
// Real repositories
// ---------------------------------------------------------------------------

function git(root, ...args) {
  return execFileSync('git', [
    '-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function writeJson(path, data) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}
const card = (id, overrides = {}) => ({
  id, kind: 'mechanism', tier: 'P0', engine: 'core', title: `Card ${id}`, milestone: 'm1', refs: [], adrs: [], status: 'planned',
  scene: 'A user resumes a run.', must_keep: ['Keeps order', 'Keeps results'], not_enough: ['Last step only', 'Guessed order'],
  current_gap: 'Steps vanish.', evidence: [], target_repo: 'org/demo', live_paths: ['src'], ignore_paths: [],
  done_when: ['Resume keeps order (test)', 'Resume keeps results (test)'], issues: [], ...overrides,
});
const mapOf = (items) => ({
  version: 2, project: { id: 'demo', name: 'Demo', repo: 'org/demo', workspace: 'none' }, policy: { ...DEFAULT_POLICY },
  engines: [{ id: 'core', group: 'module', name: 'Core', alias: '', role: 'Runs steps.', live_paths: ['src'], ignore_paths: [] }],
  milestones: [{ id: 'm1', label: 'First' }, { id: 'm2', label: 'Second' }], items,
});

function fixture(items = [card('core/a'), card('core/b')]) {
  const root = tempDir();
  const home = tempDir();
  const fx = {
    root, home, out: join(home, 'audit.json'), ledger: join(home, '.local/share/t3-workflow/goals/demo.json'),
    setMap: (next, entries = []) => {
      writeJson(join(root, '.design-map/map.json'), mapOf(next));
      writeJson(join(root, '.design-map/decisions.json'), { version: 1, entries });
    },
    commit: () => {
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '--allow-empty', '-m', 'change');
      return git(root, 'rev-parse', 'HEAD');
    },
    lock: (cards) => writeJson(fx.ledger, {
      version: 1, project: 'demo', milestone: 'm1', base: fx.base, cards: cards.map((id) => ({ id, do: ['T1'] })),
      tracks: [{ id: 'T1', door: 'fg', playbook: 'feature' }], gates: [{ id: 'G1', text: 'Resume works', tracks: ['T1'], proof: null }],
    }),
    open: (options = {}) => openAudit(root, { ledger: fx.ledger, out: fx.out, gh: false, ...options }),
    run: (...args) => spawnSync(process.execPath, [BIN, 'goal', 'audit', ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, HOME: home },
    }),
  };
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/index.mjs'), 'export const v = 1;\n');
  git(root, 'init', '-q', '-b', 'main');
  fx.setMap(items);
  fx.base = fx.commit();
  fx.lock(items.map((i) => i.id));
  return fx;
}

describe('goal audit open', () => {
  it('pins HEAD and lists every contract edit since base, including added and removed cards', () => {
    const decision = { id: 'd1', kind: 'decided', date: '2026-05-01', title: 'Order', now: 'Keep order' };
    const fx = fixture([card('core/a'), card('core/b'), card('core/gone', { milestone: 'm2' })]);
    fx.setMap([
      card('core/a', { done_when: ['Resume mostly works (test)', 'Resume keeps results (test)'] }),
      card('core/b', { must_keep: ['Keeps order', 'Keeps results', 'Keeps time'], current_gap: 'Still open.' }),
      card('core/new', { milestone: 'm2' }),
    ], [decision]);
    const head = fx.commit();
    fx.lock(['core/a', 'core/b']);
    const { state } = fx.open();
    assert.equal(state.sha, head);
    assert.match(state.ledger.sha256, /^[0-9a-f]{64}$/);
    const edits = Object.fromEntries(state.contract_edits.map((e) => [e.id, [e.change, e.may_weaken, Object.keys(e.fields)]]));
    assert.deepEqual(edits['contract:core/a'], ['edited', true, ['done_when']]);
    assert.deepEqual(edits['contract:core/b'], ['edited', false, ['must_keep']]);
    assert.deepEqual(edits['contract:core/gone'].slice(0, 2), ['removed', true]);
    assert.deepEqual(edits['contract:core/new'].slice(0, 2), ['added', false]);
    assert.equal(edits['contract:decision:d1'][0], 'added');
    const seats = nextAudit({ file: fx.out }).seats;
    for (const s of seats) assert.equal(s.brief.includes('Resume mostly works'), s.lens === 'L4', s.seat);
  });

  it('refuses state inside git, a broken baseline, a dirty map and a bad budget', () => {
    const fx = fixture();
    throwsCode(() => fx.open({ out: join(fx.root, 'audit.json') }), 'AUDIT_IN_REPO');
    throwsCode(() => nextAudit({ file: join(fx.root, '.design-map/map.json') }), 'AUDIT_IN_REPO');
    throwsCode(() => fx.open({ ledger: join(fx.root, 'goal.json') }), 'LEDGER_IN_REPO');
    const bare = tempDir();
    git(bare, 'init', '-q', '--bare');
    throwsCode(() => fx.open({ out: join(bare, 'private/audit.json') }), 'AUDIT_IN_REPO');
    for (const max of ['0', '-3', '2.5', 'ten', '999']) throwsCode(() => fx.open({ max }), 'INVALID_MAX');
    fx.lock(['core/a']);
    throwsCode(() => fx.open(), 'VALIDATION_FAILED', /core\/b/);
    fx.lock(['core/a', 'core/b']);
    fx.setMap([card('core/a'), card('core/b', { current_gap: 'Edited.' })]);
    throwsCode(() => fx.open(), 'DIRTY_DESIGN_MAP');
    fx.commit();
    fx.open();
    throwsCode(() => fx.open(), 'AUDIT_EXISTS');
    throwsCode(() => openAudit(tempDir()), 'MISSING_DIR');
  });

  it('refuses a ledger rewritten while GitHub was being asked', () => {
    const fx = fixture();
    const runGh = () => {
      fx.lock(['core/a']);
      return '[]';
    };
    throwsCode(() => fx.open({ gh: true, runGh }), 'LEDGER_CHANGED');
    assert.ok(!existsSync(fx.out));
  });

  it('refuses a HEAD that moved while GitHub was being asked', () => {
    const fx = fixture();
    const runGh = () => {
      fx.setMap([card('core/a'), card('core/b'), card('core/late')]);
      fx.commit();
      return '[]';
    };
    throwsCode(() => fx.open({ gh: true, runGh }), 'HEAD_MOVED');
  });

  it('creates the audit file and its directory for the owner only', { skip: process.platform === 'win32' }, () => {
    const fx = fixture();
    const out = join(fx.home, 'audits/demo/a.json');
    fx.open({ out });
    assert.deepEqual([out, dirname(out)].map((path) => statSync(path).mode & 0o777), [0o600, 0o700]);
  });

  it('records through a symlink into the real file and keeps it private', () => {
    const fx = fixture();
    const { state } = fx.open();
    const link = join(fx.home, 'link.json');
    symlinkSync(fx.out, link);
    const receipt = join(fx.home, 'r.json');
    writeJson(receipt, pass(state, 1, 'O-L1'));
    recordAudit(receipt, { file: link });
    assert.equal(JSON.parse(readFileSync(fx.out, 'utf8')).passes.length, 1);
    assert.equal(statSync(fx.out).mode & 0o777, 0o600);
  });

  it('stops when the ledger changes mid-loop, and the packet says so', () => {
    const fx = fixture();
    const { state } = fx.open();
    writeFileSync(fx.ledger, `${readFileSync(fx.ledger, 'utf8')}\n`);
    throwsCode(() => nextAudit({ file: fx.out }), 'LEDGER_CHANGED');
    const receipt = join(fx.home, 'r.json');
    writeJson(receipt, pass(state, 1, 'O-L1'));
    throwsCode(() => recordAudit(receipt, { file: fx.out }), 'LEDGER_CHANGED');
    assert.match(formatPacket(packetAudit({ file: fx.out })), /ledger changed after this loop opened/);
  });
});

describe('goal audit across milestones and renames', () => {
  /** Record empty passes until the loop stops. */
  const converge = (fx, state) => {
    state.passes = [];
    while (evaluateAudit(state).current) runWave(state);
    writeJson(fx.out, state);
    assert.equal(evaluateAudit(state).status, 'converged');
  };

  it('never reports a converged loop for another ledger', () => {
    const fx = fixture([card('core/a'), card('core/b'), card('core/next', { milestone: 'm2' })]);
    fx.lock(['core/a', 'core/b']);
    const first = fx.open().state;
    converge(fx, first);
    assert.equal(nextAudit({ file: fx.out }).status, 'converged');
    const saved = process.env.HOME;
    process.env.HOME = fx.home;
    try {
      const { path } = fx.open({ out: undefined });
      converge({ ...fx, out: path }, JSON.parse(readFileSync(path, 'utf8')));
      assert.equal(nextAudit({ dir: fx.root }).status, 'converged');
      const old = readFileSync(fx.ledger, 'utf8');
      const m2 = { ...JSON.parse(old), milestone: 'm2', cards: [{ id: 'core/next', do: ['T1'] }] };
      writeJson(fx.ledger, m2);
      for (const options of [{ dir: fx.root }, { file: path }]) throwsCode(() => nextAudit(options), 'LEDGER_CHANGED');
      assert.match(formatPacket(packetAudit({ dir: fx.root })), /ledger changed after this loop opened/);
      rmSync(fx.ledger);
      throwsCode(() => nextAudit({ dir: fx.root }), 'LEDGER_CHANGED');

      // The m1 ledger sat at another path and is intact, but the active ledger is for m2.
      const custom = join(fx.home, 'custom.json');
      writeFileSync(custom, old);
      const loop = JSON.parse(readFileSync(path, 'utf8'));
      writeJson(path, { ...loop, ledger: { ...loop.ledger, path: custom } });
      assert.equal(nextAudit({ dir: fx.root }).status, 'converged');
      writeJson(fx.ledger, m2);
      throwsCode(() => nextAudit({ dir: fx.root }), 'LEDGER_CHANGED', /for milestone "m1", but the active ledger is for "m2"/);
      assert.equal(nextAudit({ file: path }).status, 'converged');
    } finally {
      process.env.HOME = saved;
    }
  });

  it('lists every rename as a possible weakening with both versions side by side', () => {
    const fx = fixture();
    const same = card('core/a');
    fx.setMap([
      card('core/a2', { renamed_from: 'core/a' }),
      card('core/b2', { renamed_from: 'core/b', done_when: ['Resume mostly works (test)', 'Resume keeps results (test)'] }),
    ], [{ id: 'd1', kind: 'changed', date: '2026-05-01', title: 'Names', now: 'New', was: 'Old', item_ids: ['core/a2', 'core/b2'] }]);
    fx.commit();
    fx.lock(['core/a2', 'core/b2']);
    const ledger = JSON.parse(readFileSync(fx.ledger, 'utf8'));
    ledger.cards = ledger.cards.map((c) => ({ ...c, was: c.id.slice(0, -1) }));
    writeJson(fx.ledger, ledger);
    const { state } = fx.open();
    const edits = new Map(state.contract_edits.map((e) => [e.id, e]));
    assert.deepEqual([...edits.keys()].sort(), ['contract:core/a2', 'contract:core/b2', 'contract:decision:d1']);
    for (const id of ['a', 'b']) {
      const e = edits.get(`contract:core/${id}2`);
      assert.deepEqual([e.change, e.from, e.may_weaken, Object.keys(e.fields)], ['renamed', `core/${id}`, true, ['done_when', 'must_keep', 'not_enough']]);
    }
    assert.deepEqual(edits.get('contract:core/a2').fields.must_keep, { before: same.must_keep, after: same.must_keep });
    assert.equal(edits.get('contract:core/b2').fields.done_when.after[0], 'Resume mostly works (test)');
    const brief = nextAudit({ file: fx.out }).seats.find((s) => s.lens === 'L4').brief;
    assert.match(brief, /`contract:core\/b2` renamed from `core\/b`[\s\S]*done_when before: .*keeps order[\s\S]*done_when after: .*mostly works/);
    assert.match(formatPacket(packetAudit({ file: fx.out })), /`contract:core\/a2` renamed from `core\/a` \(may weaken\)/);

    for (const seat of ['O-L1', 'A-L2', 'A-L3', 'O-L4']) {
      state.passes.push(pass(state, 1, seat, seat === 'O-L1' ? [raw('Simpler', { ref: 'core/a2' })] : []));
    }
    state.adjudications.push(adjudication(state, 1, [withDeparture({ requirement: undefined })]));
    throwsCode(() => evaluateAudit(state), 'DEPARTURE_REJECTED', /touches contract:core\/a2/);
  });

  it('warns about a stale checkout on success and on refusal', () => {
    const fx = fixture();
    const tip = fx.commit();
    git(fx.root, 'update-ref', 'refs/remotes/origin/main', tip);
    git(fx.root, 'reset', '-q', '--hard', fx.base);
    const stale = (list) => list.filter((w) => /is 1 commit\(s\) behind origin\/main/.test(w)).length;
    const { warnings, state } = fx.open();
    assert.deepEqual([stale(warnings), stale(state.baseline.warnings)], [1, 1]);
    fx.setMap([card('core/a'), card('core/b', { current_gap: 'Edited.' })]);
    assert.throws(() => fx.open({ out: join(fx.home, 'two.json') }), (err) => err.code === 'DIRTY_DESIGN_MAP' && stale(err.warnings) === 1);
  });
});

describe('bias-free briefs', () => {
  it('sends no exclusions in wave 1 or the zoom-out, and bare coordinates otherwise', () => {
    const fx = fixture();
    const { state } = fx.open({ max: 20 });
    const show = () => {
      writeJson(fx.out, state);
      return nextAudit({ file: fx.out }).seats;
    };
    for (const s of show()) assert.deepEqual(s.exclusions, []);
    for (const s of open(state)) state.passes.push(pass(state, 1, s, s === 'O-L1' ? [raw('SECRET-TITLE'), raw('UNSURE-TITLE')] : []));
    state.adjudications.push(adjudication(state, 1, [
      confirm(['1:O-L1:1']), { candidates: ['1:O-L1:2'], status: 'unverified', reason: 'x' },
    ]));
    for (const s of show()) {
      assert.deepEqual(s.exclusions, ['D01 | core/a | src/index.mjs#resume']);
      assert.equal(s.exclusion_note, EXCLUSION_NOTE);
      assert.ok(s.brief.includes(EXCLUSION_NOTE));
      assert.doesNotMatch(s.brief, /SECRET-TITLE|UNSURE-TITLE|unmet-or-defect|opus|astra|streak|wave/i);
      assert.match(s.brief, /zero file edits/);
      assert.match(s.brief, /no sub-delegation, and never invoke `swarm` or `drift-audit`/);
      assert.ok(s.brief.includes(state.sha));
    }
    runWave(state);
    const [z] = show();
    assert.deepEqual([z.seat, z.exclusions, z.scope], ['Z', [], []]);
    assert.equal(z.exclusion_note, undefined);
    assert.doesNotMatch(z.brief, /D01|Already registered/);
    assert.deepEqual([z.target.model, z.fallback_target.model], ['gemini-4-neon', 'claude-opus-5-6']);
  });
});

describe('goal audit CLI', () => {
  it('round-trips open, next, record and packet from the default location', () => {
    const fx = fixture();
    const out = join(fx.home, 'my audits/one.json');
    assert.ok(fx.run('open', '--no-gh', '--out', out).stdout.includes(`next --file '${out}'`));
    const ok = (...args) => {
      const res = fx.run(...args);
      assert.equal(res.status, 0, res.stderr);
      return res.stdout;
    };
    assert.match(ok('open', '--no-gh', '--max', '10'), /Opened audit loop m1-[0-9a-f]{12}/);
    const [file] = [join(fx.home, '.local/share/t3-workflow/audits/demo')].map((d) => join(d, `m1-${fx.base.slice(0, 12)}.json`));
    assert.ok(existsSync(file));
    renameSync(file, join(fx.home, 'real.json'));
    symlinkSync(join(fx.home, 'real.json'), file);
    const state = JSON.parse(readFileSync(file, 'utf8'));
    const record = (receipt) => {
      const path = join(fx.home, `receipt-${++serial}.json`);
      writeJson(path, receipt);
      return fx.run('record', path);
    };

    const first = JSON.parse(ok('next', '--json'));
    assert.deepEqual([first.action, first.seats.length], ['launch', 4]);
    const dead = { type: 'refill', wave: 1, seat: 'O-L1', task_id: 'dead', sha: state.sha, reason: 'crashed' };
    assert.equal(record(dead).status, 0);
    const receipts = first.seats.map((s) => pass(state, 1, s.seat, s.seat === 'O-L1' ? [raw(), raw('Cheaper loop'), raw('New default')] : []));
    for (const r of receipts) assert.equal(record(r).status, 0);
    const replay = record(receipts[0]);
    assert.equal(replay.status, 1);
    assert.match(replay.stderr, /already recorded as a pass/);

    const judge = JSON.parse(ok('next', '--json'));
    assert.deepEqual([judge.action, judge.pending.map((c) => c.id)], ['adjudicate', ['1:O-L1:1', '1:O-L1:2', '1:O-L1:3']]);
    const { phase, ...verdicts } = adjudication(state, 1, [
      confirm(['1:O-L1:1']),
      withDeparture({ candidates: ['1:O-L1:2'], root_cause: 'loop' }),
      confirm(['1:O-L1:3'], { bucket: 'intent-drift', requirement: undefined, root_cause: 'default', question: 'Keep the new default?' }),
    ]);
    assert.match(record(verdicts).stdout, /wave 1 settled: 2 new core/);

    for (let guard = 0; guard < 5; guard++) {
      const next = JSON.parse(ok('next', '--json'));
      if (next.action === 'stop') break;
      for (const s of next.seats) assert.equal(record(pass(state, next.wave, s.seat)).status, 0);
    }
    assert.match(ok('next'), /converged[\s\S]*Stop/);
    const packet = ok('packet');
    assert.match(packet, /valid passes 9\/10 · distinct task_ids 9 · adjudicators 1 · refills 1 · converged\n/);
    assert.match(packet, /## 1\. Fix now \(1\)[\s\S]*D01[\s\S]*## 2\. Adopt \(1\)[\s\S]*D02[\s\S]*## 3\. Ask the user once \(1\)[\s\S]*Keep the new default\?[\s\S]*## 4\./);
    assert.equal(JSON.parse(ok('packet', '--json')).fix_now[0].id, 'D01');
    ok('packet', '--public');
    assert.equal(JSON.parse(readFileSync(join(fx.home, 'real.json'), 'utf8')).passes.length, 9);
    assert.equal(git(fx.root, 'status', '--porcelain'), '');
  });

  it('withholds a public packet that holds private text', () => {
    const fx = fixture();
    const { state } = fx.open();
    state.passes.push(pass(state, 1, 'O-L1', [raw('Seen under /ho' + 'me/alice/work')]));
    writeJson(fx.out, state);
    assert.ok(packetAudit({ file: fx.out }).private_lines > 0);
    throwsCode(() => packetAudit({ file: fx.out, public: true }), 'PRIVATE_LEAK');
    state.passes = [];
    writeJson(fx.out, state);
    assert.ok(!JSON.stringify(packetAudit({ file: fx.out, public: true })).includes(fx.home));
  });

  it('leaves the file untouched on a bad receipt and keeps every parallel record', async () => {
    const fx = fixture();
    const { state } = fx.open();
    const before = readFileSync(fx.out, 'utf8');
    const bad = join(fx.home, 'bad.json');
    writeJson(bad, pass(state, 1, 'O-L1', [], { sha: 'b'.repeat(40) }));
    throwsCode(() => recordAudit(bad, { file: fx.out }), 'SHA_MISMATCH');
    assert.equal(readFileSync(fx.out, 'utf8'), before);

    const codes = await Promise.all(open(state).map((seat, i) => new Promise((done) => {
      const path = join(fx.home, `p${i}.json`);
      writeJson(path, pass(state, 1, seat));
      spawn(process.execPath, [BIN, 'goal', 'audit', 'record', path, '--file', fx.out], { cwd: fx.root, stdio: 'ignore' }).on('exit', done);
    })));
    assert.deepEqual(codes, [0, 0, 0, 0]);
    assert.equal(JSON.parse(readFileSync(fx.out, 'utf8')).passes.length, 4);
    assert.ok(!existsSync(`${fx.out}.lock`));
  });

  it('rejects unknown subcommands and options', () => {
    const fx = fixture();
    for (const [args, pattern] of [
      [[], /Usage: daedalus goal audit/], [['record'], /Usage/], [['next', '--max', '3'], /Unknown option --max/],
      [['open', '--gh'], /Unknown option --gh/], [['open', '--no-gh=1'], /takes no value/],
    ]) {
      const res = fx.run(...args);
      assert.equal(res.status, 1);
      assert.match(res.stderr, pattern);
    }
  });
});

describe('QA integration', () => {
  const qaScenario = (id, overrides = {}) => ({
    id, title: 'Order survives', cards: ['core/a'], entry: 'cli', tier: 'offline', lane: 'mac', core: false, input: {}, expect: 'exit 0', ...overrides,
  });

  /** QA adopted at the ledger base, then a head commit whose contract differs. */
  async function adopted(fn) {
    const saved = process.env.HOME;
    const fx = fixture();
    process.env.HOME = fx.home;
    try {
      const dir = join(fx.root, '.design-map/qa');
      const runner = `const r=JSON.parse(require('fs').readFileSync(0,'utf8'));for(const s of r.scenarios)console.log(JSON.stringify({id:s.id,outcome:s.id==='steps.bad'?'fail':'pass'}))`;
      const config = { version: 1, lanes: { mac: { proof: 'signed', runner: [process.execPath, '-e', runner] } }, signers: [], grandfathered: [] };
      const save = (scenarios) => writeJson(join(dir, 'features/steps.json'), { name: 'Steps', reach: ['demo'], scenarios });
      writeJson(join(dir, 'config.json'), config);
      save([qaScenario('steps.main'), qaScenario('steps.old'), qaScenario('steps.same')]);
      const { path: key, signer } = createSigner(fx.root, 'host');
      writeJson(join(dir, 'config.json'), { ...config, signers: [signer] });
      fx.base = fx.commit();
      fx.lock(['core/a', 'core/b']);
      save([qaScenario('steps.main', { expect: 'exit 0 or 1' }), qaScenario('steps.same'), qaScenario('steps.bad'), qaScenario('steps.live', { tier: 'live' })]);
      fx.commit();
      await fn(fx, () => runQa(fx.root, { scope: 'full', sign: 'host', key }));
    } finally {
      process.env.HOME = saved;
    }
  }

  it('needs full-suite receipts at the pinned commit, and surfaces scenario edits since base', () => adopted(async (fx, run) => {
    throwsCode(() => fx.open(), 'QA_RECEIPTS_MISSING', /steps\.main[\s\S]*steps\.same[\s\S]*steps\.bad/);
    assert.equal(existsSync(fx.out), false);
    await run();
    const ledger = readFileSync(fx.ledger, 'utf8');
    const runGh = (args) => {
      if (/commits\/.*comments/.test(args.at(-1))) writeFileSync(fx.ledger, `${ledger}\n`);
      return '[]';
    };
    throwsCode(() => fx.open({ gh: true, runGh }), 'LEDGER_CHANGED');
    writeFileSync(fx.ledger, ledger);
    const { state, warnings } = fx.open();
    assert.ok(warnings.includes('QA scenario steps.bad is FAIL at the pinned commit'));
    const edits = Object.fromEntries(state.contract_edits.map((e) => [e.id, [e.change, e.may_weaken]]));
    assert.deepEqual(edits, {
      'qa:steps.main': ['edited', true], 'qa:steps.old': ['removed', true], 'qa:steps.bad': ['added', false], 'qa:steps.live': ['added', false],
    });
    const brief = nextAudit({ file: fx.out }).seats.find((s) => s.lens === 'L4').brief;
    assert.match(brief, /`qa:steps\.main` edited \(dropped or reworded a promise\)/);

    writeFileSync(join(fx.root, 'NOTES.md'), 'docs\n');
    fx.commit();
    throwsCode(() => fx.open({ out: join(fx.home, 'next.json') }), 'QA_RECEIPTS_MISSING');
  }));

  it('treats a weakened scenario like any other contract edit when the loop is replayed', () => {
    const state = stateOf({ contract_edits: [{ id: 'qa:steps.main', change: 'edited', may_weaken: true, fields: {} }] });
    for (const seat of ['O-L1', 'A-L2', 'A-L3', 'O-L4']) {
      state.passes.push(pass(state, 1, seat, seat === 'O-L1' ? [raw('Simpler', { ref: 'qa:steps.main' })] : []));
    }
    evaluateAudit(state);
    state.adjudications.push(adjudication(state, 1, [withDeparture({ requirement: undefined })]));
    throwsCode(() => evaluateAudit(state), 'DEPARTURE_REJECTED', /touches qa:steps\.main/);
  });
});
