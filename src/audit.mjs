import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { probeGitRepo, runGit } from './check.mjs';
import {
  assertCleanDesignMap,
  checkGoal,
  defaultLedgerPath,
  findPrivateLeaks,
  loadBlocklist,
  resolveLedgerPath,
  withFreshness,
} from './goal.mjs';
import { expandHome, resolveOutsideGit, writePrivateJson } from './private-path.mjs';
import { checkCoverage } from './qa-proof.mjs';
import { qaContractEdits, readContractAt } from './qa.mjs';
import { DESIGN_MAP_DIR, DesignMapError, loadDesignMap, readJsonFile } from './schema.mjs';

// The audit file is an append-only record of receipts. Streaks, waves, finding IDs and the stop status are never
// stored: `evaluateAudit` replays the receipts and derives them, so editing a counter by hand cannot end a loop.

export const AUDIT_VERSION = 1;
export const DEFAULT_MAX_PASSES = 10;
export const MAX_PASSES_LIMIT = 200;
export const BUCKETS = ['unmet-or-defect', 'better-departure', 'intent-drift'];
export const VERDICT_STATUSES = ['confirmed', 'duplicate', 'rejected', 'unverified', 'contested'];
export const REJECT_REASONS = ['tracked', 'decision-backed', 'external', 'not-reproduced'];
export const EXCLUSION_NOTE =
  'Do not re-report this exact registered defect; any different defect at the same location IS reportable.';

export const LENSES = {
  L1: { name: 'Promise', question: 'Do the code and its proof actually satisfy every done_when entry and gate?' },
  L2: { name: 'Reality', question: 'Is it wired to the shipped entry point, or is it mocked, unwired, or falsely marked verified?' },
  L3: { name: 'Failure', question: 'What breaks on restart, partial failure, concurrency, restore, or boundary inputs?' },
  L4: { name: 'Decisions', question: 'Do defaults, ADRs, external boundaries, and the contract edits below match the recorded decisions?' },
  Z: {
    name: 'Zoom-out',
    question: 'Ignore per-card checklists. Walk end-to-end user journeys, cross-module seams, unwritten premises, and the original product intent. What is missing or wrong at that level?',
  },
};

export const FAMILIES = {
  opus: { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-6', options: { effort: 'high' } },
  astra: { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } },
  neon: { providerInstanceId: 'antigravity', model: 'gemini-4-neon', options: { thought_level: 'high' } },
};

const CORE_LENSES = ['L1', 'L2', 'L3', 'L4'];
const CORE_FAMILIES = ['opus', 'astra'];
const WAVE_1 = ['O-L1', 'A-L2', 'A-L3', 'O-L4'];
const WAVE_2 = ['A-L1', 'O-L2', 'O-L3', 'A-L4'];
const CONTRACT_LISTS = ['done_when', 'must_keep', 'not_enough'];
const CONTRACT_FIELDS = [...CONTRACT_LISTS, 'decision_lines'];
const DECISION_FIELDS = ['kind', 'date', 'title', 'now', 'was', 'item_ids'];
const INVARIANTS = ['behavior', 'defaults', 'external_contract', 'scope', 'policy'];

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// No "#", "/" or spaces: "session#item-3" is one session split into items, not a session.
const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const JOURNEY_RE = /^journey:[a-z0-9]+(?:-[a-z0-9]+)*$/;
// No spaces or pipes, so a coordinate cannot carry a title or a verdict into the next wave.
const LOCATION_RE = /^(?!\/|~|[A-Za-z]:[\\/])(?!(?:.*\/)?\.\.\/)[^\s|#:]+(?:#[^\s|]+|:\d+(?:-\d+)?)$/;
const CITE_RE = /^(?:cmd:\s*\S.*|commit:[0-9a-f]{7,64})$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim().length > 0;
const isLine = (v) => isText(v) && !/[\r\n]/.test(v);
const isLocation = (v) => typeof v === 'string' && LOCATION_RE.test(v);
const isCite = (v) => isLocation(v) || (isLine(v) && CITE_RE.test(v));
/** Stable text of a JSON value. Object key order carries no meaning. */
const canonical = (v) => JSON.stringify(v ?? null, (_, x) => (isObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const same = (a, b) => canonical(a) === canonical(b);
/** Two findings are the same defect only when cause, item and place all match. Case or spacing can be the whole difference. */
const defectKey = (f) => JSON.stringify([f.root_cause, f.ref, f.location]);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** "10", 10 and "10.0" are one measurement. */
const measure = (v) => String(v).trim().replace(/(?<![\d.])(?:\d+(?:\.\d+)?|\.\d+)(?![\d.])/g, (n) => String(Number(n)));
const isMeasure = (v) => Number.isFinite(v) || (isText(v) && /\d/.test(v));

function fail(message, code = 'AUDIT_INVALID') {
  throw new DesignMapError(message, { code });
}

function need(ok, message, code) {
  if (!ok) fail(message, code);
}

function onlyKeys(obj, allowed, label) {
  need(isObject(obj), `${label}: must be an object`);
  for (const key of Object.keys(obj)) {
    need(allowed.includes(key), `${label}: unknown key "${key}" (counters and votes are never recorded)`);
  }
}

// ---------------------------------------------------------------------------
// Contract edits since the ledger base
// ---------------------------------------------------------------------------

/**
 * Compare two design map trees. `may_weaken` marks an edit that dropped or reworded something the base promised.
 * It is a reason to look, not a verdict. A card in `renames` ({ was, id }) is always listed with every field side by side,
 * because a new name can carry a smaller promise.
 */
export function contractEdits(before, after, renames = []) {
  const edits = [];
  const index = (list) => new Map((list ?? []).map((x) => [x.id, x]));
  const entries = (v) => (Array.isArray(v) ? v : []);

  const [oldCards, newCards] = [index(before.map?.items), index(after.map?.items)];
  for (const { was, id } of renames) {
    const [a, b] = [oldCards.get(was), newCards.get(id)];
    const fields = Object.fromEntries(CONTRACT_FIELDS.filter((f) => (a?.[f] ?? b?.[f] ?? null) !== null)
      .map((f) => [f, { before: a?.[f] ?? null, after: b?.[f] ?? null }]));
    edits.push({ id: `contract:${id}`, change: 'renamed', from: was, may_weaken: true, fields });
    oldCards.delete(was);
    newCards.delete(id);
  }
  for (const id of new Set([...oldCards.keys(), ...newCards.keys()])) {
    const [a, b] = [oldCards.get(id), newCards.get(id)];
    const fields = {};
    for (const f of CONTRACT_FIELDS) {
      if (!same(a?.[f], b?.[f])) fields[f] = { before: a?.[f] ?? null, after: b?.[f] ?? null };
    }
    if (a && b && !Object.keys(fields).length) continue;
    const dropped = Object.values(fields).some((f) => {
      const kept = new Set(entries(f.after).map(canonical));
      return entries(f.before).some((x) => !kept.has(canonical(x)));
    });
    const change = !a ? 'added' : !b ? 'removed' : 'edited';
    edits.push({ id: `contract:${id}`, change, may_weaken: change === 'removed' || dropped, fields });
  }

  const [oldDecisions, newDecisions] = [index(before.decisions?.entries), index(after.decisions?.entries)];
  for (const id of new Set([...oldDecisions.keys(), ...newDecisions.keys()])) {
    const [a, b] = [oldDecisions.get(id), newDecisions.get(id)];
    const fields = {};
    for (const f of DECISION_FIELDS) {
      if (!same(a?.[f], b?.[f])) fields[f] = { before: a?.[f] ?? null, after: b?.[f] ?? null };
    }
    if (!Object.keys(fields).length) continue;
    const change = !a ? 'added' : !b ? 'removed' : 'edited';
    const reworded = Object.keys(fields).some((f) => f !== 'date');
    // Card IDs contain no colon, so a decision can never share an ID with a card.
    edits.push({ id: `contract:decision:${id}`, change, may_weaken: change !== 'added' && reworded, fields });
  }
  return [...edits, ...qaContractEdits(before.qa, after.qa)];
}

function readTree(root, sha) {
  const read = (file) => {
    const path = `${sha}:./${DESIGN_MAP_DIR}/${file}`;
    if (!runGit(root, ['cat-file', '-e', path]).ok) return null;
    const shown = runGit(root, ['show', path]);
    try {
      if (!shown.ok) throw new Error(shown.stderr);
      const data = JSON.parse(shown.stdout);
      const list = file === 'map.json' ? data?.items : data?.entries;
      if (!Array.isArray(list) || !list.every(isObject)) throw new Error('unexpected shape');
      return data;
    } catch (err) {
      return fail(`Cannot read ${DESIGN_MAP_DIR}/${file} at ${sha.slice(0, 12)}: ${err.message}`, 'GIT_FAILED');
    }
  };
  return { map: read('map.json'), decisions: read('decisions.json'), qa: readContractAt(root, sha).qa };
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

const familyOf = (letter) => (letter === 'O' ? 'opus' : 'astra');
const seatOf = (name) => (name === 'Z'
  ? { seat: 'Z', lens: 'Z', family: 'neon' }
  : { seat: name, lens: name.slice(2), family: familyOf(name[0]) });

function isCandidate({ streak, families, lenses }) {
  return streak >= 2 && CORE_FAMILIES.every((f) => families.has(f)) && CORE_LENSES.every((l) => lenses.has(l));
}

function normalSeats(ctx, size) {
  const ordinal = ctx.ordinal + 1;
  if (ordinal <= 2) return (ordinal === 1 ? WAVE_1 : WAVE_2).slice(0, size).map(seatOf);
  const turn = ordinal - 3;
  const start = (turn * 2) % 4;
  const rotated = [...CORE_LENSES.slice(start), ...CORE_LENSES.slice(0, start)];
  // A lens that has never run validly goes first, or the lens floor could stay out of reach.
  const order = [...rotated.filter((l) => !ctx.lenses.has(l)), ...rotated.filter((l) => ctx.lenses.has(l))];
  let swap = Math.floor(turn / 2) % 2;
  const missing = CORE_FAMILIES.filter((f) => !ctx.families.has(f));
  if (size === 1 && missing.length === 1) swap = missing[0] === 'astra' ? 1 : 0;
  return order.slice(0, size).map((lens, i) => seatOf(`${(i + swap) % 2 ? 'A' : 'O'}-${lens}`));
}

function planWave(ctx, max) {
  if (isCandidate(ctx)) return { kind: 'zoom-out', seats: [seatOf('Z')] };
  const remaining = max - ctx.used;
  const want = ctx.ordinal < 2 || ctx.prevNewCore >= 3 ? 4 : 2;
  let seats = normalSeats(ctx, Math.min(want, remaining));
  if (!ctx.zoomSpent && seats.length === remaining && remaining > 1) {
    // This wave would spend the whole budget. Keep one slot for the zoom-out if a smaller wave could still earn it.
    const smaller = normalSeats(ctx, remaining - 1);
    const reachable = isCandidate({
      streak: ctx.streak + smaller.length,
      families: new Set([...ctx.families, ...smaller.map((s) => s.family)]),
      lenses: new Set([...ctx.lenses, ...smaller.map((s) => s.lens)]),
    });
    if (reachable) seats = smaller;
  }
  return { kind: 'normal', seats };
}

// ---------------------------------------------------------------------------
// Receipt validation
// ---------------------------------------------------------------------------

function knownRefs(state) {
  return new Set([
    ...state.cards,
    ...state.scope.cards.map((c) => c.id),
    ...state.scope.gates.map((g) => g.id),
    ...state.contract_edits.map((e) => e.id),
  ]);
}

const PASS_KEYS = ['type', 'wave', 'seat', 'task_id', 'sha', 'model', 'fallback_reason', 'coverage', 'findings'];
const REFILL_KEYS = ['type', 'wave', 'seat', 'task_id', 'sha', 'reason'];
const OMISSION_KEYS = ['wave', 'seat', 'reason'];
const ADJUDICATION_KEYS = ['type', 'wave', 'phase', 'task_id', 'sha', 'verdicts'];
const RAW_KEYS = ['ref', 'location', 'title', 'requirement', 'expected', 'observed', 'recheck', 'citation'];
const VERDICT_KEYS = [
  'candidates', 'update', 'status', 'duplicate_of', 'reason', 'note', 'cite', 'bucket', 'core', 'minor_reason', 'root_cause',
  'question', 'behavior_invariant_proof', 'weakens_contract', 'improvement_proof', ...RAW_KEYS,
];

function checkSession(rec, state, label) {
  need(typeof rec.task_id === 'string' && TASK_RE.test(rec.task_id), `${label}: task_id must be one bare session ID`);
  need(rec.sha === state.sha, `${label}: sha ${rec.sha ?? '(missing)'} does not match the pinned commit ${state.sha}`, 'SHA_MISMATCH');
}

function checkPass(pass, seat, state, refs) {
  const label = `pass ${pass.wave}:${pass.seat}`;
  onlyKeys(pass, PASS_KEYS, label);
  checkSession(pass, state, label);
  need(isLine(pass.model), `${label}: model must name the model that ran`);
  const ran = (family) => {
    const { providerInstanceId, model } = FAMILIES[family];
    return [model, `${providerInstanceId}/${model}`].includes(pass.model);
  };
  const fallback = seat.seat === 'Z' && ran('opus');
  need(
    fallback || ran(seat.family),
    `${label}: seat needs the ${seat.family} family (${FAMILIES[seat.family].model}), receipt says ${pass.model}`,
  );
  if (fallback) need(isText(pass.fallback_reason), `${label}: a zoom-out on opus needs fallback_reason`);
  need(Array.isArray(pass.coverage) && pass.coverage.length > 0, `${label}: coverage must cite at least one checked item`);
  for (const c of pass.coverage) {
    onlyKeys(c, ['ref', 'cite', 'checked'], `${label}.coverage`);
    need(
      refs.has(c.ref) || (seat.seat === 'Z' && typeof c.ref === 'string' && JOURNEY_RE.test(c.ref)),
      `${label}.coverage: unknown ref "${c.ref}"${seat.seat === 'Z' ? ', use a known ID or journey:<kebab-name>' : ''}`,
    );
    need(isCite(c.cite), `${label}.coverage(${c.ref}): cite must be path#symbol, path:line, cmd:<command> or commit:<sha>`);
    need(isText(c.checked), `${label}.coverage(${c.ref}): checked must say what was observed`);
  }
  need(Array.isArray(pass.findings), `${label}: findings must be an array, empty when nothing was found`);
  for (const [i, f] of pass.findings.entries()) {
    const at = `${label}.findings[${i}]`;
    onlyKeys(f, RAW_KEYS, at);
    checkCoordinates(f, refs, at);
    for (const key of ['expected', 'observed']) need(isText(f[key]), `${at}: ${key} is required`);
  }
}

function checkCoordinates(f, refs, label) {
  need(isLine(f.title), `${label}: title must be a single line`);
  need(
    refs.has(f.ref) || (typeof f.ref === 'string' && JOURNEY_RE.test(f.ref)),
    `${label}: ref must be a known card, gate or contract edit, or journey:<kebab-name> (got "${f.ref}")`,
  );
  need(isLocation(f.location), `${label}: location must be a repository path#symbol or path:line without spaces`);
}

function checkConfirmed(f, verdict, state, refs, label) {
  checkCoordinates(f, refs, label);
  need(BUCKETS.includes(f.bucket), `${label}: a confirmed finding needs one bucket of ${BUCKETS.join(', ')}`);
  need(typeof f.core === 'boolean', `${label}: core must be true or false`);
  need(isLine(f.root_cause), `${label}: root_cause must be a single line`);
  for (const key of ['expected', 'observed']) need(isText(f[key]), `${label}: ${key} is required`);
  // The reporter's own recheck is a claim. Confirmation needs one the adjudicator supplies.
  need(
    isText(verdict.recheck) || isCite(verdict.citation),
    `${label}: confirming needs the adjudicator's own recheck or citation`,
  );
  if (f.requirement !== undefined || f.bucket === 'unmet-or-defect') {
    need(
      state.requirements.includes(f.requirement) || state.contract_edits.some((e) => e.id === f.requirement),
      `${label}: requirement "${f.requirement ?? '(missing)'}" is not a recorded requirement. Without one this is intent-drift or unverified`,
    );
  }
  if (f.bucket === 'better-departure') checkDeparture(f, state, label);
  else if (!f.core) need(isText(f.minor_reason), `${label}: core false needs minor_reason`);
  if (f.bucket === 'intent-drift') need(isText(f.question), `${label}: intent-drift needs the question to ask the user`);
}

function checkDeparture(f, state, label) {
  const at = `${label}: better-departure`;
  const redirect = 'Classify it as intent-drift instead';
  need(f.weakens_contract === false, `${at} must state weakens_contract: false. ${redirect}`, 'DEPARTURE_REJECTED');
  const invariant = f.behavior_invariant_proof;
  need(
    isObject(invariant) && INVARIANTS.every((k) => isText(invariant[k])),
    `${at} needs behavior_invariant_proof with evidence for ${INVARIANTS.join(', ')}. ${redirect}`,
    'DEPARTURE_REJECTED',
  );
  const gain = f.improvement_proof;
  need(
    isObject(gain) && isText(gain.metric) && isText(gain.regression_check) && isMeasure(gain.before) && isMeasure(gain.after)
      && measure(gain.before) !== measure(gain.after),
    `${at} needs improvement_proof with metric, differing measured before and after, and regression_check. ${redirect}`,
    'DEPARTURE_REJECTED',
  );
  need(!f.core, `${at} changes no behavior, so core must be false`, 'DEPARTURE_REJECTED');
}

/** Every report folded into a departure counts here, or a weakened card could hide behind a clean one. */
function checkUnweakened(reports, state, label) {
  const targets = reports.flatMap((r) => [r.ref, r.requirement]).filter(Boolean);
  const weakened = state.contract_edits.find((e) => {
    const id = e.id.replace(/^(?:contract|qa):/, '');
    return e.may_weaken && targets.some((t) => t === e.id || t === id || t.startsWith(`${id}.`));
  });
  need(
    !weakened,
    `${label}: better-departure touches ${weakened?.id}, whose contract lost or reworded text since base. Classify it as intent-drift instead`,
    'DEPARTURE_REJECTED',
  );
}

// ---------------------------------------------------------------------------
// Findings registry
// ---------------------------------------------------------------------------

const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));

function createRegistry(state, refs) {
  const items = [];
  const candidates = new Map();
  let lastId = 0;

  let settled = new Set();
  const open = (key) => isText(key) && items.find((i) => (i.id === key || i.candidates.includes(key)) && i.status !== 'duplicate');

  const reports = (ids) => ids.map((id) => candidates.get(id).raw);

  function merge(into, item, ids, label) {
    if (into.fields.bucket === 'better-departure') {
      checkUnweakened([...reports(ids), ...(item ? [item.fields] : [])], state, label);
    }
    into.candidates.push(...ids);
    if (item) Object.assign(item, { status: 'duplicate', candidates: [] });
  }

  function apply(verdict, label) {
    onlyKeys(verdict, VERDICT_KEYS, label);
    need(VERDICT_STATUSES.includes(verdict.status), `${label}: status must be one of ${VERDICT_STATUSES.join(', ')}`);
    need(
      (verdict.candidates === undefined) !== (verdict.update === undefined),
      `${label}: needs exactly one of candidates (first verdict) or update (an existing finding)`,
    );
    let item = null;
    let ids = [];
    let source;
    if (verdict.update !== undefined) {
      item = open(verdict.update);
      need(item, `${label}: no finding "${verdict.update}" to update`);
      source = item.fields;
    } else {
      ids = verdict.candidates;
      need(Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length, `${label}: candidates must list unique IDs`);
      for (const id of ids) {
        need(candidates.has(id), `${label}: unknown candidate "${id}"`);
        need(!candidates.get(id).judged, `${label}: candidate "${id}" already has a verdict, use update`);
      }
      source = candidates.get(ids[0]).raw;
    }
    for (const id of ids) candidates.get(id).judged = true;

    const { status } = verdict;
    if (status !== 'confirmed') {
      need(verdict.bucket === undefined && verdict.core === undefined, `${label}: ${status} stays outside the three buckets`);
    }
    if (status === 'duplicate') {
      const target = open(verdict.duplicate_of);
      need(target && target !== item && target.status === 'confirmed', `${label}: duplicate_of must name a confirmed finding`);
      merge(target, item, item ? item.candidates : ids, label);
      return;
    }
    need(verdict.duplicate_of === undefined, `${label}: duplicate_of belongs to status duplicate`);

    const fields = { ...source, ...pick(verdict, VERDICT_KEYS.filter((k) => !['candidates', 'update', 'status'].includes(k))) };
    if (status === 'confirmed') {
      checkConfirmed(fields, verdict, state, refs, label);
      if (fields.bucket === 'better-departure') checkUnweakened([fields, ...reports(item ? item.candidates : ids)], state, label);
      const twin = items.find((i) => i !== item && i.status === 'confirmed'
        && defectKey(i.fields) === defectKey(fields));
      if (twin) {
        need(
          twin.fields.bucket === fields.bucket && twin.fields.core === fields.core,
          `${label}: this defect is already registered as ${twin.id} with another bucket or core value, update ${twin.id} instead`,
        );
        merge(twin, item, item ? item.candidates : ids, label);
        return;
      }
    } else if (status === 'rejected') {
      need(REJECT_REASONS.includes(verdict.reason), `${label}: rejected needs reason of ${REJECT_REASONS.join(', ')}`);
      need(isLine(verdict.cite), `${label}: rejected needs cite, the record or check that settles it`);
    } else {
      need(isText(verdict.reason), `${label}: ${status} needs reason`);
    }

    if (!item) {
      item = { id: null, candidates: [...ids] };
      items.push(item);
    }
    if (status !== 'confirmed') {
      delete fields.bucket;
      delete fields.core;
    }
    Object.assign(item, { status, fields });
    if (status === 'confirmed' && !item.id) item.id = `D${String(++lastId).padStart(2, '0')}`;
  }

  /**
   * Count core findings that stand confirmed now and did not at the last settlement. Counting what stands instead of
   * verdicts means a merge inside the wave counts once, while an update that swaps in another defect counts as new.
   */
  function settleCore() {
    const standing = items.filter((i) => i.status === 'confirmed' && i.fields.core).map((i) => `${i.id} ${defectKey(i.fields)}`);
    const fresh = standing.filter((k) => !settled.has(k)).length;
    settled = new Set(standing);
    return fresh;
  }

  return {
    items,
    apply,
    settleCore,
    addPass(pass) {
      for (const [i, raw] of pass.findings.entries()) {
        candidates.set(`${pass.wave}:${pass.seat}:${i + 1}`, { raw, judged: false });
      }
    },
    pending: () => [...candidates].filter(([, c]) => !c.judged).map(([id, c]) => ({ id, ...c.raw })),
    confirmed: () => items.filter((i) => i.status === 'confirmed').sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))),
  };
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

const STATE_KEYS = [
  'version', 'project', 'milestone', 'loop', 'opened_at', 'max', 'sha', 'base', 'ledger', 'baseline', 'scope', 'cards',
  'requirements', 'contract_edits', 'passes', 'refills', 'omissions', 'adjudications',
];

function checkState(state) {
  onlyKeys(state, STATE_KEYS, 'audit');
  need(state.version === AUDIT_VERSION, `audit.version: must be ${AUDIT_VERSION}`);
  need(typeof state.sha === 'string' && SHA_RE.test(state.sha), 'audit.sha: must be a full commit SHA');
  need(Number.isInteger(state.max) && state.max >= 1 && state.max <= MAX_PASSES_LIMIT, `audit.max: must be 1..${MAX_PASSES_LIMIT}`);
  need(isObject(state.ledger) && isText(state.ledger.path) && isText(state.ledger.sha256), 'audit.ledger: needs path and sha256');
  need(
    isObject(state.scope) && ['cards', 'gates'].every((k) => Array.isArray(state.scope[k]) && state.scope[k].every(isObject)),
    'audit.scope: needs cards and gates',
  );
  need(state.scope.cards.length + state.scope.gates.length > 0, 'audit.scope: nothing to audit');
  for (const key of ['cards', 'requirements', 'contract_edits', 'passes', 'refills', 'omissions', 'adjudications']) {
    need(Array.isArray(state[key]), `audit.${key}: must be an array`);
  }
  for (const key of ['contract_edits', 'passes', 'refills', 'omissions', 'adjudications']) {
    need(state[key].every(isObject), `audit.${key}: every entry must be an object`);
  }
}

function checkTaskIds(state) {
  const used = new Map();
  for (const [kind, list] of [['pass', state.passes], ['refill', state.refills]]) {
    for (const rec of list) {
      const before = used.get(rec.task_id);
      need(!before, `task_id "${rec.task_id}" already recorded as a ${before}. One pass is one fresh session`, 'DUPLICATE_TASK');
      used.set(rec.task_id, kind);
    }
  }
  for (const rec of state.adjudications) {
    need(!used.has(rec.task_id), `task_id "${rec.task_id}" ran a seat, so it cannot adjudicate`, 'DUPLICATE_TASK');
  }
}

/**
 * Replay every receipt and derive the live state. Pure: no clock, no disk, no stored counters.
 * A wave is judged only once all its seats are filled or omitted and every candidate has a verdict, so the order
 * in which parallel passes arrive cannot matter.
 */
export function evaluateAudit(state) {
  checkState(state);
  checkTaskIds(state);
  const refs = knownRefs(state);
  const registry = createRegistry(state, refs);
  const ctx = {
    streak: 0, families: new Set(), lenses: new Set(), zoomSpent: false, used: 0, ordinal: 0, prevNewCore: 0,
  };
  const waves = [];
  const resetStreak = () => {
    ctx.streak = 0;
    ctx.families = new Set();
  };
  const of = (list, wave) => list.filter((r) => r.wave === wave);
  const applyAll = (records, label) => {
    for (const rec of records) {
      onlyKeys(rec, ADJUDICATION_KEYS, label);
      checkSession(rec, state, label);
      need(Array.isArray(rec.verdicts) && rec.verdicts.length > 0, `${label}: verdicts must not be empty`);
      for (const [i, v] of rec.verdicts.entries()) registry.apply(v, `${label}.verdicts[${i}]`);
    }
  };

  let wave = 1;
  let current = null;
  let status = 'active';
  for (; ; wave++) {
    const verdicts = of(state.adjudications, wave);
    for (const v of verdicts) need(['before', 'during'].includes(v.phase), `adjudication ${wave}: phase must be before or during`);
    // A finding confirmed after the loop stopped reopens the question before the next wave is planned.
    // Each record counts on its own: no wave groups them, so a rejection and a later re-confirmation must not cancel out.
    let late = 0;
    for (const v of verdicts.filter((r) => r.phase === 'before')) {
      applyAll([v], `adjudication ${wave}`);
      late += registry.settleCore();
    }
    if (late) {
      resetStreak();
      ctx.prevNewCore = late;
    }

    const candidate = isCandidate(ctx);
    const open = registry.items.some((i) => i.status === 'unverified' || i.status === 'contested');
    if (candidate && ctx.zoomSpent) status = open ? 'converged-with-unverified' : 'converged';
    else if (ctx.used >= state.max) status = candidate ? 'candidate-unconfirmed' : 'exhausted';
    if (status !== 'active') break;

    const plan = planWave(ctx, state.max);
    const exclusions = wave === 1 || plan.kind === 'zoom-out'
      ? []
      : registry.confirmed().map((i) => `${i.id} | ${i.fields.ref} | ${i.fields.location}`);
    const seats = new Map(plan.seats.map((s) => [s.seat, { ...s, state: 'open' }]));
    const claim = (rec, what) => {
      const seat = seats.get(rec.seat);
      need(seat, `${what} ${wave}:${rec.seat}: wave ${wave} has no such seat (${[...seats.keys()].join(', ')})`);
      return seat;
    };
    const passes = of(state.passes, wave);
    for (const pass of passes) {
      const seat = claim(pass, 'pass');
      need(seat.state === 'open', `pass ${wave}:${pass.seat}: seat is already ${seat.state}`);
      checkPass(pass, seat, state, refs);
      seat.state = 'filled';
      registry.addPass(pass);
    }
    for (const rec of of(state.refills, wave)) {
      onlyKeys(rec, REFILL_KEYS, `refill ${wave}:${rec.seat}`);
      claim(rec, 'refill');
      checkSession(rec, state, `refill ${wave}:${rec.seat}`);
      need(isText(rec.reason), `refill ${wave}:${rec.seat}: reason must say why the session failed`);
    }
    for (const rec of of(state.omissions, wave)) {
      onlyKeys(rec, OMISSION_KEYS, `omission ${wave}:${rec.seat}`);
      const seat = claim(rec, 'omission');
      need(seat.state === 'open', `omission ${wave}:${rec.seat}: seat is already ${seat.state}`);
      need(isText(rec.reason), `omission ${wave}:${rec.seat}: reason is required`);
      seat.state = 'omitted';
    }
    applyAll(verdicts.filter((v) => v.phase === 'during'), `adjudication ${wave}`);

    const all = [...seats.values()];
    const openSeats = all.filter((s) => s.state === 'open');
    const pending = registry.pending();
    if (openSeats.length || pending.length) {
      current = { wave, kind: plan.kind, ordinal: ctx.ordinal + 1, seats: all, open: openSeats, pending, exclusions };
      break;
    }

    // Settle the whole wave at once.
    const newCore = registry.settleCore();
    const omitted = all.filter((s) => s.state === 'omitted').map((s) => s.seat);
    const refsOf = (list) => new Set(list.flatMap((p) => p.coverage.map((c) => c.ref)));
    const covered = refsOf(passes);
    const decided = refsOf(passes.filter((p) => seats.get(p.seat).lens === 'L4'));
    const edits = state.contract_edits.map((e) => e.id);
    const uncovered = plan.kind === 'zoom-out' ? [] : [
      ...[...state.scope.cards, ...state.scope.gates].map((s) => s.id).filter((r) => !covered.has(r)),
      // Only Decisions seats are shown the contract edits, so only their coverage counts.
      ...(plan.seats.some((s) => s.lens === 'L4') ? edits.filter((r) => !decided.has(r)) : []),
    ];
    // An omitted seat spends its slot without becoming a pass, so a loop of omissions still ends.
    ctx.used += all.length;
    for (const s of all) {
      // A Decisions seat that skipped a contract edit did not run its lens.
      const ran = s.state === 'filled' && s.lens !== 'Z' && (s.lens !== 'L4' || edits.every((r) => decided.has(r)));
      if (ran) ctx.lenses.add(s.lens);
    }
    if (newCore || omitted.length || uncovered.length) resetStreak();
    else {
      ctx.streak += passes.length;
      for (const s of all) ctx.families.add(s.family);
    }
    if (plan.kind === 'normal') ctx.ordinal++;
    else if (passes.length) ctx.zoomSpent = true;
    ctx.prevNewCore = newCore;
    waves.push({
      wave, kind: plan.kind, seats: all.map((s) => s.seat), passes: passes.length, new_core: newCore, omitted, uncovered, streak: ctx.streak,
    });
  }

  for (const key of ['passes', 'refills', 'omissions', 'adjudications']) {
    for (const rec of state[key]) {
      const reached = Number.isInteger(rec.wave) && rec.wave >= 1
        && (rec.wave < wave || (rec.wave === wave && (current || key === 'adjudications')));
      need(reached, `${key}: wave ${rec.wave} is not open (${current ? `current wave is ${wave}` : `loop stopped: ${status}`})`);
    }
  }
  if (!current) {
    need(
      !state.adjudications.some((a) => a.wave === wave && a.phase === 'during'),
      `adjudications: wave ${wave} is not open (loop stopped: ${status})`,
    );
  }

  return {
    status,
    wave,
    current,
    waves,
    streak: ctx.streak,
    zoom_out_spent: ctx.zoomSpent,
    lenses: [...ctx.lenses].sort(),
    used: ctx.used,
    counts: {
      passes: state.passes.length,
      max: state.max,
      task_ids: new Set(state.passes.map((p) => p.task_id)).size,
      adjudicators: new Set(state.adjudications.map((a) => a.task_id)).size,
      refills: state.refills.length,
      omitted: state.omissions.length,
    },
    findings: registry.items.filter((i) => i.status !== 'duplicate')
      .map(({ id, candidates, status: s, fields }) => ({ id, candidates, status: s, ...fields })),
  };
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export function defaultAuditDir(projectId) {
  return join(homedir(), '.local/share/t3-workflow/audits', projectId);
}

/** The real path, so a symlink and its target share one lock and one file. */
function outsideGit(raw) {
  const path = resolveOutsideGit(raw, 'Audit state', 'AUDIT_IN_REPO');
  return existsSync(path) ? realpathSync(path) : path;
}

/** The named file, or the most recently opened loop of the project at `dir`. */
function findAudit({ dir = process.cwd(), file } = {}) {
  if (file) return outsideGit(file);
  const { map } = loadDesignMap(dir);
  need(ID_RE.test(map.project?.id ?? ''), 'map.json.project.id: cannot name an audit directory');
  const folder = dirname(outsideGit(join(defaultAuditDir(map.project.id), 'any.json')));
  const files = existsSync(folder) ? readdirSync(folder).filter((f) => f.endsWith('.json')) : [];
  need(files.length, `No audit loop for "${map.project.id}". Run \`daedalus goal audit open\` or pass --file`, 'MISSING_FILE');
  const newest = files
    .map((f) => join(folder, f))
    .map((path) => ({ path, at: String(readJsonFile(path, `audit ${path}`)?.opened_at ?? '') }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.path < b.path ? 1 : -1))[0].path;
  return outsideGit(newest);
}

function loadAudit(options) {
  const path = findAudit(options);
  const state = readJsonFile(path, `audit ${path}`);
  return { path, state, live: evaluateAudit(state) };
}

function ledgerChanged(state) {
  return !existsSync(state.ledger.path) || sha256(readFileSync(state.ledger.path)) !== state.ledger.sha256;
}

function assertLedgerFrozen(state) {
  need(
    !ledgerChanged(state),
    `The goal ledger changed after this loop opened, so its scope is stale: ${state.ledger.path}. Open a new loop`,
    'LEDGER_CHANGED',
  );
}

/** Parallel passes finish together, so several `record` calls may race on one file. */
function withLock(path, fn) {
  const lock = `${path}.lock`;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      need(attempt < 100, `Audit state is locked. If no other command is running, remove ${lock}`, 'AUDIT_LOCKED');
      Atomics.wait(pause, 0, 0, 100);
    }
  }
  try {
    return fn();
  } finally {
    rmdirSync(lock);
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** With no --file, the newest loop may belong to an earlier milestone whose ledger sits at another path. */
function assertActiveMilestone(state) {
  const active = defaultLedgerPath(state.project);
  if (state.ledger.path === active || !existsSync(active)) return;
  const { milestone } = readJsonFile(active, `goal ledger ${active}`) ?? {};
  need(
    milestone === state.milestone,
    `The newest audit loop "${state.loop}" is for milestone "${state.milestone}", but the active ledger is for "${milestone}". Open a new loop or pass --file`,
    'LEDGER_CHANGED',
  );
}

function parseMax(max) {
  if (max === undefined) return DEFAULT_MAX_PASSES;
  const n = /^\d+$/.test(String(max)) ? Number(max) : NaN;
  need(n >= 1 && n <= MAX_PASSES_LIMIT, `--max must be an integer from 1 to ${MAX_PASSES_LIMIT}`, 'INVALID_MAX');
  return n;
}

function requirementRefs(map, decisions, gates) {
  const refs = new Set(gates.map((g) => g.id));
  for (const item of map.items) {
    for (const f of CONTRACT_FIELDS) (item[f] ?? []).forEach((_, i) => refs.add(`${item.id}.${f}[${i}]`));
    for (const n of item.adrs) refs.add(`adr:${n}`);
  }
  for (const d of decisions.entries) refs.add(`decision:${d.id}`);
  return [...refs];
}

/** An audit of a QA-enabled repository starts from a full offline run at the pinned commit. Its verdicts are warnings. */
function checkSuiteReceipts(root, sha, { gh, runGh }) {
  const res = checkCoverage(root, { target: sha, scope: 'full', exact: true, gh, runGh });
  need(
    !res.missing.length,
    `Missing full-suite offline QA receipts at ${sha.slice(0, 12)}:\n${res.missing.map((s) => `  - ${s.id} [${s.lane}] ${s.reason}`).join('\n')}\nRun \`daedalus qa run --scope full --sign <signer>\` at this commit, then open again`,
    'QA_RECEIPTS_MISSING',
  );
  return [
    ...res.warnings,
    ...res.verdicts.filter((v) => v.state !== 'PASS').map((v) => `QA scenario ${v.id} is ${v.state} at the pinned commit`),
  ];
}

export function openAudit(dir = process.cwd(), options = {}) {
  // The baseline check reports a stale checkout on success. This adds it to every refusal as well.
  return withFreshness(dir, () => startLoop(dir, options));
}

function startLoop(dir, { ledger: ledgerPath, out, loop, max, gh = true, runGh, now = new Date() }) {
  const passes = parseMax(max);
  const { root, map } = loadDesignMap(dir);
  const path = resolveLedgerPath(ledgerPath, map.project?.id);
  if (loop !== undefined) need(ID_RE.test(loop), '--loop: use letters, digits, ".", "_" or "-"', 'INVALID_LOOP');
  if (out) outsideGit(out);
  need(probeGitRepo(root) === 'repo', 'An audit pins a commit, so the target must be a git repository', 'GIT_FAILED');
  const readHead = () => {
    const head = runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    need(head.ok && SHA_RE.test(head.stdout.trim()), `Cannot read HEAD of the target repository: ${head.stderr}`, 'GIT_FAILED');
    return head.stdout.trim();
  };
  const sha = readHead();
  // Runs `daedalus check` on the map as well, so a loop never starts on a broken baseline.
  need(existsSync(path), `Missing required file: goal ledger ${path}`, 'MISSING_FILE');
  const raw = readFileSync(path);
  const baseline = checkGoal(dir, { ledger: ledgerPath, gh, ...(runGh && { runGh }) });
  // GitHub lookups take a while. Freeze exactly the ledger that was checked.
  const assertUnmoved = () => {
    need(existsSync(path) && readFileSync(path).equals(raw), 'The goal ledger changed while it was being checked. Run open again', 'LEDGER_CHANGED');
    need(readHead() === sha, 'HEAD moved while the baseline was being checked. Run open again', 'HEAD_MOVED');
  };
  assertUnmoved();
  const ledger = JSON.parse(raw.toString('utf8'));

  const status = runGit(root, ['status', '--porcelain', '--untracked-files=all']);
  need(status.ok, `git status failed: ${status.stderr}`, 'GIT_FAILED');
  assertCleanDesignMap(root, 'the pinned commit would not match the checked map');

  const warnings = [...baseline.warnings];
  if (status.stdout.trim()) warnings.push('the checkout has uncommitted changes, which this loop does not audit');
  if (passes < 5) warnings.push(`a budget of ${passes} cannot converge: four lenses and one zoom-out need 5 passes`);
  const after = readTree(root, sha);
  need(after.map && after.decisions, `HEAD has no committed ${DESIGN_MAP_DIR}/`, 'GIT_FAILED');
  if (after.qa?.config !== undefined) {
    warnings.push(...checkSuiteReceipts(root, sha, { gh, runGh }));
    assertUnmoved();
  }
  const before = readTree(root, ledger.base);
  if (!before.map) warnings.push('the ledger base has no design map, so contract edits since base are unknown');

  const id = loop ?? `${ledger.milestone}-${sha.slice(0, 12)}`;
  const folder = defaultAuditDir(map.project.id);
  let target = outsideGit(out ?? join(folder, `${id}.json`));
  let name = id;
  for (let n = 2; !out && loop === undefined && existsSync(target); n++) {
    name = `${id}-${n}`;
    target = join(folder, `${name}.json`);
  }
  const gates = ledger.gates.map(({ id: gate, text }) => ({ id: gate, text }));
  const state = {
    version: AUDIT_VERSION,
    project: map.project.id,
    milestone: ledger.milestone,
    loop: name,
    opened_at: now.toISOString(),
    max: passes,
    sha,
    base: ledger.base,
    ledger: { path, sha256: sha256(raw) },
    baseline: { gh, warnings },
    scope: {
      cards: ledger.cards.map((c) => ({ id: c.id, plan: c.do ? 'do' : c.move ? `move to ${c.move}` : `external: ${c.external}` })),
      gates,
    },
    cards: after.map.items.map((i) => i.id),
    requirements: requirementRefs(after.map, after.decisions, gates),
    contract_edits: before.map ? contractEdits(before, after, ledger.cards.filter((c) => c.was !== undefined)) : [],
    passes: [],
    refills: [],
    omissions: [],
    adjudications: [],
  };
  const live = evaluateAudit(state);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  withLock(target, () => {
    need(!existsSync(target), `Audit loop already exists: ${target}. Pass another --loop or --out`, 'AUDIT_EXISTS');
    writePrivateJson(target, state);
  });
  return { path: target, state, live, warnings };
}

const rotate = (list, by) => (list.length ? [...list.slice(by % list.length), ...list.slice(0, by % list.length)] : []);

function renderPassBrief(state, seat, { scope, exclusions, edits }) {
  const lens = LENSES[seat.lens];
  const lines = [
    'Door / Playbook: invoke fc (read-only).',
    '',
    `# Drift audit pass: ${lens.name}`,
    '',
    `Question: ${lens.question}`,
    '',
    '## Ground rules',
    '',
    `- Work in your own isolated worktree at commit ${state.sha}. Confirm \`git rev-parse HEAD\` prints it. If not, stop and report BLOCKED.`,
    '- Read-only: zero file edits. Checks that write belong in a temporary directory.',
    '- Do the work yourself: no sub-delegation, and never invoke `swarm` or `drift-audit`.',
    '- Report only what you observed at this commit, with a location for every claim. An honest empty list is a valid result.',
  ];
  if (seat.lens === 'Z') {
    lines.push('', '## Scope', '', `The whole product as shipped at this commit, for milestone \`${state.milestone}\`. Name each journey you walked.`);
  } else {
    lines.push(
      '', '## Scope', '',
      `Check every entry, in this order. Card contracts are in \`${DESIGN_MAP_DIR}/map.json\`, decisions in \`${DESIGN_MAP_DIR}/decisions.json\`.`, '',
      ...scope.map((s) => (s.text ? `- gate \`${s.id}\`: ${s.text}` : `- card \`${s.id}\` (${s.plan})`)),
    );
  }
  if (edits.length) {
    lines.push('', '## Contract edits since the goal was locked', '', 'Each one needs a recorded decision behind it. Cover every ID.', '');
    for (const e of edits) {
      const note = e.change === 'renamed' ? ` from \`${e.from}\` (compare every field, the new name may promise less)`
        : e.may_weaken ? ' (dropped or reworded a promise)' : '';
      lines.push(`- \`${e.id}\` ${e.change}${note}`);
      for (const [field, { before, after }] of Object.entries(e.fields)) {
        lines.push(`  - ${field} before: ${JSON.stringify(before)}`, `  - ${field} after: ${JSON.stringify(after)}`);
      }
    }
  }
  if (exclusions.length) {
    lines.push('', '## Already registered', '', EXCLUSION_NOTE, '', ...exclusions.map((e) => `- ${e}`));
  }
  const ref = seat.lens === 'Z' ? 'journey:<kebab-name>' : '<card, gate or contract ID from the scope>';
  lines.push(
    '', '## Report', '', 'End with one JSON object and nothing after it:', '', '```json',
    JSON.stringify({
      sha: state.sha,
      coverage: [{ ref, cite: '<path#symbol | path:line | cmd:command | commit:sha>', checked: '<what you observed>' }],
      findings: [{
        ref,
        location: '<path#symbol or path:line>',
        title: '<one line>',
        expected: '<what the contract or intent asks for>',
        observed: '<what happens>',
        recheck: '<read-only command that shows it>',
      }],
    }, null, 2),
    '```',
  );
  return `${lines.join('\n')}\n`;
}

export function nextAudit(options = {}) {
  const { path, state, live } = loadAudit(options);
  // A stopped loop answers only for the ledger it audited, so check that before reporting any status.
  assertLedgerFrozen(state);
  if (!options.file) assertActiveMilestone(state);
  const out = {
    loop: state.loop,
    file: path,
    sha: state.sha,
    status: live.status,
    action: 'stop',
    wave: live.current?.wave ?? null,
    budget: { used: live.used, max: state.max },
    streak: live.streak,
    zoom_out_spent: live.zoom_out_spent,
    seats: [],
    pending: [],
  };
  if (!live.current) return out;
  const { open, seats, ordinal, exclusions, pending } = live.current;
  out.action = open.length ? 'launch' : 'adjudicate';
  out.pending = pending;
  const everything = [...state.scope.cards, ...state.scope.gates];
  out.seats = open.map((seat) => {
    const at = seats.findIndex((s) => s.seat === seat.seat);
    // Seats start at different cards, so the tail of a long list is not always the part read last.
    const offset = Math.floor((everything.length * at) / seats.length) + ordinal - 1;
    const payload = {
      scope: seat.lens === 'Z' ? [] : rotate(everything, offset),
      exclusions,
      edits: seat.lens === 'L4' ? state.contract_edits : [],
    };
    return {
      seat: seat.seat,
      lens: seat.lens,
      family: seat.family,
      target: FAMILIES[seat.family],
      ...(seat.lens === 'Z' && { fallback_target: FAMILIES.opus }),
      scope: payload.scope.map((s) => s.id),
      exclusions,
      ...(exclusions.length && { exclusion_note: EXCLUSION_NOTE }),
      ...(payload.edits.length && { contract_edits: payload.edits }),
      brief: renderPassBrief(state, seat, payload),
    };
  });
  return out;
}

const targetName = (t) => `${t.providerInstanceId}/${t.model} ${Object.entries(t.options).map(([k, v]) => `${k}=${v}`).join(' ')}`;

export function formatAuditNext(res) {
  const head = `[${res.loop}] ${res.status} · budget ${res.budget.used}/${res.budget.max} · streak ${res.streak} · zoom-out ${res.zoom_out_spent ? 'spent' : 'not run'}`;
  if (res.action === 'stop') return `${head}\nStop. Run \`daedalus goal audit packet\`.`;
  const lines = [head];
  if (res.seats.length) {
    lines.push(`Wave ${res.wave}: launch ${res.seats.length} fresh session${res.seats.length === 1 ? '' : 's'} (--json carries the briefs)`);
    for (const s of res.seats) {
      lines.push(`  ${s.seat} · ${LENSES[s.lens].name} · ${targetName(s.target)}${s.fallback_target ? ` (fallback ${targetName(s.fallback_target)})` : ''}`);
    }
  }
  if (res.pending.length) {
    lines.push(`Wave ${res.wave}: adjudicate ${res.pending.length} candidate${res.pending.length === 1 ? '' : 's'}`);
    for (const c of res.pending) lines.push(`  ${c.id} · ${c.ref} · ${c.location} · ${c.title}`);
  }
  return lines.join('\n');
}

/** Append one receipt to a copy of the state. The caller replays the copy, so an invalid receipt never lands. */
function append(state, live, receipt) {
  need(isObject(receipt), 'receipt: must be a JSON object');
  const next = structuredClone(state);
  const { type } = receipt;
  const { wave } = live;
  if (['pass', 'refill', 'settle'].includes(type)) {
    need(live.current, `${type}: the loop already stopped (${live.status})`);
    need(receipt.wave === wave, `${type}: wave ${receipt.wave} is not open (current wave is ${wave})`);
  }
  if (type === 'pass') next.passes.push(receipt);
  else if (type === 'refill') next.refills.push(receipt);
  else if (type === 'settle') {
    onlyKeys(receipt, ['type', 'wave', 'omitted'], 'settle');
    need(Array.isArray(receipt.omitted) && receipt.omitted.length && receipt.omitted.every(isObject), 'settle: omitted must list { seat, reason }');
    for (const o of receipt.omitted) {
      onlyKeys(o, ['seat', 'reason'], 'settle.omitted');
      next.omissions.push({ wave: receipt.wave, ...o });
    }
  } else if (type === 'adjudication') {
    onlyKeys(receipt, ADJUDICATION_KEYS.filter((k) => k !== 'phase'), 'adjudication');
    need(receipt.wave === undefined || receipt.wave === wave, `adjudication: wave ${receipt.wave} is not open (current wave is ${wave})`);
    next.adjudications.push({ ...receipt, wave, phase: live.current ? 'during' : 'before' });
  } else fail('receipt: type must be one of pass, refill, settle, adjudication');
  return next;
}

export function recordAudit(receiptPath, options = {}) {
  const receipt = readJsonFile(resolve(expandHome(receiptPath)), `receipt ${receiptPath}`);
  const path = findAudit(options);
  need(existsSync(path), `Missing required file: audit ${path}`, 'MISSING_FILE');
  return withLock(path, () => {
    const { state, live } = loadAudit({ file: path });
    assertLedgerFrozen(state);
    const next = append(state, live, receipt);
    const after = evaluateAudit(next);
    writePrivateJson(path, next);
    return { path, type: receipt.type, settled: after.waves.slice(live.waves.length), live: after };
  });
}

export function formatRecord({ type, settled, live }) {
  const lines = [`Recorded ${type}`];
  for (const w of settled) {
    const why = [
      w.new_core && `${w.new_core} new core`,
      w.omitted.length && `omitted ${w.omitted.join(', ')}`,
      w.uncovered.length && `uncovered ${w.uncovered.join(', ')}`,
    ].filter(Boolean);
    lines.push(`  wave ${w.wave} settled: ${why.join(' · ') || 'no new core drift'} · streak ${w.streak}`);
  }
  if (live.current) {
    const { wave, open, pending } = live.current;
    lines.push(`  wave ${wave}: ${open.length} open seat${open.length === 1 ? '' : 's'}, ${pending.length} awaiting a verdict`);
  } else lines.push(`  loop stopped: ${live.status}`);
  return lines.join('\n');
}

export function packetAudit(options = {}) {
  const { path, state, live } = loadAudit(options);
  const confirmed = (bucket) => live.findings
    .filter((f) => f.status === 'confirmed' && f.bucket === bucket)
    .sort((a, b) => Number(b.core) - Number(a.core) || Number(a.id.slice(1)) - Number(b.id.slice(1)));
  const packet = {
    loop: state.loop,
    file: path,
    project: state.project,
    milestone: state.milestone,
    sha: state.sha,
    base: state.base,
    status: live.status,
    ...live.counts,
    lenses: live.lenses,
    zoom_out_spent: live.zoom_out_spent,
    contract_edits: state.contract_edits,
    warnings: [
      ...(state.baseline?.warnings ?? []),
      ...(ledgerChanged(state) ? ['the goal ledger changed after this loop opened'] : []),
    ],
    waves: live.waves,
    fix_now: confirmed('unmet-or-defect'),
    adopt: confirmed('better-departure'),
    ask_once: confirmed('intent-drift'),
    not_drift: live.findings.filter((f) => f.status === 'rejected'),
    unverified: [
      ...live.findings.filter((f) => f.status === 'unverified' || f.status === 'contested'),
      ...(live.current?.pending ?? []).map((c) => ({ ...c, candidates: [c.id], status: 'awaiting-verdict' })),
    ],
  };
  if (options.public) delete packet.file;
  // The state path is private by nature, so it is dropped from a public packet and not counted as a leak otherwise.
  const text = `${formatPacket(packet)}\n${JSON.stringify({ ...packet, file: undefined }, null, 2)}`;
  const leaks = findPrivateLeaks(text, loadBlocklist(options.blocklist));
  if (options.public && leaks.length) {
    throw new DesignMapError(
      `Packet withheld, it contains private text:\n${leaks.map((l) => `  - ${l}`).join('\n')}`,
      { code: 'PRIVATE_LEAK', issues: leaks },
    );
  }
  return { ...packet, private_lines: leaks.length };
}

const STATUS_MEANING = {
  active: 'Loop still running. Nothing below is final.',
  converged: 'Repeated fresh passes stopped finding new core drift. That says the list is saturated, not that the code is clean.',
  'converged-with-unverified': 'No new core drift, but the unverified items below are still unsettled.',
  'candidate-unconfirmed': 'The budget ran out before the zoom-out pass. Not converged.',
  exhausted: 'The budget ran out while core drift was still turning up, or coverage was incomplete. Not converged.',
};

export function formatPacket(p) {
  const flat = (v) => (typeof v === 'string' ? v : JSON.stringify(v)).trim().replace(/\s+/g, ' ');
  const detail = (f, keys) => keys.filter((k) => f[k] !== undefined).map((k) => `  - ${k.replaceAll('_', ' ')}: ${flat(f[k])}`);
  const COMMON = ['requirement', 'expected', 'observed', 'recheck', 'citation'];
  const section = (title, intro, list, render) => ['', `## ${title} (${list.length})`, '', intro, '', ...(list.length ? list.flatMap(render) : ['- none'])];
  const entry = (extra) => (f) => [
    `- **${f.id}** ${f.core === false && f.bucket !== 'better-departure' ? '(minor) ' : ''}\`${f.ref}\` \`${f.location}\`: ${flat(f.title)}`,
    ...detail(f, [...COMMON, ...extra]),
  ];
  const aside = (f) => [
    `- [${f.status === 'rejected' ? f.reason : f.status}] ${f.id ?? f.candidates[0]} \`${f.ref}\` \`${f.location}\`: ${flat(f.title)}`,
    ...detail(f, f.status === 'rejected' ? ['cite', 'note'] : ['reason', 'cite', 'note']),
  ];
  return `${[
    `# Drift Packet: ${p.loop}`,
    '',
    `valid passes ${p.passes}/${p.max} · distinct task_ids ${p.task_ids} · adjudicators ${p.adjudicators} · refills ${p.refills} · ${p.status}`,
    '',
    STATUS_MEANING[p.status],
    '',
    `- Pinned commit: \`${p.sha}\` (ledger base \`${p.base}\`)`,
    `- Lenses run: ${p.lenses.join(', ') || 'none'} · zoom-out ${p.zoom_out_spent ? 'run' : 'not run'} · omitted seats ${p.omitted}`,
    `- Contract edits since base: ${p.contract_edits.map((e) => `\`${e.id}\` ${e.change}${e.from ? ` from \`${e.from}\`` : ''}${e.may_weaken ? ' (may weaken)' : ''}`).join(', ') || 'none'}`,
    ...p.waves.filter((w) => w.uncovered.length).map((w) => `- Wave ${w.wave} left uncovered: ${w.uncovered.join(', ')}`),
    ...p.warnings.map((w) => `- Warning: ${flat(w)}`),
    ...section('1. Fix now', 'Unmet requirements and defects. The active session fixes these immediately.', p.fix_now, entry(['minor_reason'])),
    ...section(
      '2. Adopt', 'Better departures. The active session adopts these, syncs the map, ADR and ledger, and reports a short summary afterwards.',
      p.adopt, entry(['behavior_invariant_proof', 'improvement_proof']),
    ),
    ...section(
      '3. Ask the user once', 'Intent drift. Collect these into one confirmation, and keep unrelated fixes moving meanwhile.',
      p.ask_once, entry(['question', 'minor_reason']),
    ),
    ...section('4. Not drift or unverified', 'No action by default. Unverified items were never forced into a bucket.', [...p.not_drift, ...p.unverified], aside),
  ].join('\n')}\n`;
}
