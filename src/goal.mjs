import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { formatBrief } from './brief.mjs';
import {
  COMMIT_RE,
  checkLoadedDesignMap,
  probeGitRepo,
  resolveCommits,
  runGit,
  shallowHint,
} from './check.mjs';
import { expandHome, resolveOutsideGit, writePrivateJson } from './private-path.mjs';
import { checkCoverage } from './qa-proof.mjs';
import { QA_CONFIG_PATH, QA_FEATURES_DIR, loadQa, qaScenarios } from './qa.mjs';
import {
  DESIGN_MAP_DIR,
  DesignMapError,
  PRIVATE_RE,
  collectLinkedDecisions,
  effectiveDialogue,
  loadDesignMap,
  normalizeRepoPath,
  readJsonFile,
  resolveDesignMapDir,
  writeFileAtomic,
} from './schema.mjs';

export const GOAL_VERSION = 1;
export const DOORS = ['fg', 'fw', 'fc', 'fu'];
export const TRACK_KINDS = ['hygiene', 'harden', 'doc_sync'];

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FULL_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ADR_DIRS = ['docs/decisions', 'docs/adr', 'docs/adrs'];

const LEDGER_KEYS = new Set(['version', 'project', 'milestone', 'base', 'cards', 'tracks', 'gates']);
const CARD_KEYS = new Set(['id', 'was', 'do', 'move', 'external']);
const TRACK_KEYS = new Set([
  'id', 'kind', 'after', 'door', 'playbook', 'harden', 'writes', 'pr', 'thread', 'merged',
]);
const GATE_KEYS = new Set(['id', 'text', 'tracks', 'proof']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim().length > 0;
const isLine = (v) => isText(v) && !/[\r\n]/.test(v);
const isHarden = (track) => track.harden === true || track.kind === 'harden';
const isPrep = (track) =>
  /^W0(?:-|$)/.test(track.id) || track.kind === 'doc_sync' || /^doc[_-]sync$/.test(track.playbook);

function fail(message, code, extra = {}) {
  throw Object.assign(new DesignMapError(message, { code, issues: extra.issues }), {
    warnings: extra.warnings ?? [],
  });
}

// ---------------------------------------------------------------------------
// Ledger location: thread links and PR state are private, so they never live in a repository.
// ---------------------------------------------------------------------------

export function defaultLedgerPath(projectId) {
  return join(homedir(), '.local/share/t3-workflow/goals', `${projectId}.json`);
}

export function resolveLedgerPath(ledger, projectId) {
  return resolveOutsideGit(ledger || defaultLedgerPath(projectId), 'Goal ledger', 'LEDGER_IN_REPO');
}

/** Ledger text is untrusted here, so reduce it to one safe file name segment. */
function nameSegment(value) {
  const text = typeof value === 'string' ? value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 64) : '';
  return text || null;
}

/** A dangling symlink looks missing to existsSync, yet its target may only be unmounted, so never treat it as free. */
function ledgerPresent(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink() && !existsSync(path)) return 'dangling';
  return Boolean(entry);
}

const failDangling = (path) => fail(`Goal ledger is a dangling symlink: ${path}. Restore its target or remove the link`, 'LEDGER_DANGLING');

function syncToDisk(path, flags) {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Copy a ledger byte for byte into the private archive beside it, never replacing an earlier copy. On return the copy
 * is on disk and still matches the ledger, so the caller may remove or replace the original.
 */
function copyToArchive(path, { project, suffix, now }) {
  const raw = readFileSync(path);
  let ledger = null;
  try {
    ledger = JSON.parse(raw.toString('utf8'));
  } catch {
    // An unreadable ledger is still worth keeping. Only its file name loses detail.
  }
  const stamp = now.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
  const owner = nameSegment(ledger?.project) ?? nameSegment(project) ?? 'unknown';
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  const stem = `${owner}-${nameSegment(ledger?.milestone) ?? 'unknown'}-${stamp}-${hash}${suffix}`;
  const outside = (target) => resolveOutsideGit(target, 'Goal ledger archive', 'LEDGER_IN_REPO');
  const folder = join(dirname(path), 'archive');
  outside(join(folder, 'any.json'));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (lstatSync(folder).isDirectory()) chmodSync(folder, 0o700);
  // Work on the real directory from here on, so swapping a symlink cannot redirect the copy.
  const realFolder = realpathSync(folder);
  for (let n = 1; ; n++) {
    const target = outside(join(realFolder, `${stem}${n > 1 ? `-${n}` : ''}.json`));
    try {
      // Exclusive creation reserves the name against a parallel archive and never follows a planted symlink.
      closeSync(openSync(target, 'wx', 0o600));
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    try {
      writeFileAtomic(target, raw, { mode: 0o600 });
      syncToDisk(target, 'r+');
      // The name must survive a crash as well, and so must a new archive directory. Windows cannot sync a directory.
      if (process.platform !== 'win32') for (const dir of [realFolder, dirname(path)]) syncToDisk(dir, 'r');
    } catch (err) {
      rmSync(target, { force: true });
      throw err;
    }
    if (!readFileSync(path).equals(raw)) {
      fail(`The goal ledger changed while it was being archived, so it was kept. Run the command again. Earlier copy: ${target}`, 'LEDGER_CHANGED');
    }
    return target;
  }
}

// ---------------------------------------------------------------------------
// Pure validation: shape, graph, and card partition
// ---------------------------------------------------------------------------

function shapeErrors(ledger) {
  const errors = [];
  const keys = (obj, allowed, label) => {
    for (const key of Object.keys(obj)) {
      if (!allowed.has(key)) errors.push(`${label}: unknown key "${key}" (derived state is never stored)`);
    }
  };
  const idList = (value, label) => {
    if (!Array.isArray(value) || !value.every((x) => typeof x === 'string')) {
      errors.push(`${label}: must be an array of IDs`);
    } else if (new Set(value).size !== value.length) {
      errors.push(`${label}: contains duplicate IDs`);
    }
  };
  const entries = (name, allowed, visit) => {
    if (!Array.isArray(ledger[name])) {
      errors.push(`${name}: must be an array`);
      return;
    }
    const seen = new Set();
    for (const [i, entry] of ledger[name].entries()) {
      if (!isObject(entry) || !isLine(entry.id)) {
        errors.push(`${name}[${i}]: must be an object with an id`);
        continue;
      }
      const label = `${name.slice(0, -1)}(${entry.id})`;
      if (seen.has(entry.id)) errors.push(`${label}: duplicate ID`);
      seen.add(entry.id);
      keys(entry, allowed, label);
      visit(entry, label);
    }
  };

  if (!isObject(ledger)) return ['ledger: must be a JSON object'];
  keys(ledger, LEDGER_KEYS, 'ledger');
  if (ledger.version !== GOAL_VERSION) errors.push(`version: must be ${GOAL_VERSION}`);
  if (!isText(ledger.project)) errors.push('project: must be a project ID');
  if (!isText(ledger.milestone)) errors.push('milestone: must be a milestone ID');
  if (typeof ledger.base !== 'string' || !COMMIT_RE.test(ledger.base)) {
    errors.push('base: must be a 7..40 or 64 char hex commit SHA');
  }

  entries('cards', CARD_KEYS, (card, label) => {
    const ways = ['do', 'move', 'external'].filter((k) => Object.hasOwn(card, k));
    if (card.was !== undefined && !isLine(card.was)) errors.push(`${label}.was: must be the card ID at base`);
    if (ways.length !== 1) {
      errors.push(`${label}: needs exactly one of do, move, external (found ${ways.length})`);
    }
    if (ways.includes('do')) {
      idList(card.do, `${label}.do`);
      if (Array.isArray(card.do) && !card.do.length) errors.push(`${label}.do: not classified yet, list at least one track`);
    }
    if (ways.includes('move') && !isText(card.move)) errors.push(`${label}.move: must be a milestone ID`);
    if (ways.includes('external') && !isText(card.external)) errors.push(`${label}.external: must state a reason`);
  });

  entries('tracks', TRACK_KEYS, (track, label) => {
    if (!ID_RE.test(track.id)) errors.push(`${label}.id: use letters, digits, ".", "_" or "-"`);
    if (track.kind !== undefined && !TRACK_KINDS.includes(track.kind)) {
      errors.push(`${label}.kind: must be one of ${TRACK_KINDS.join(', ')}`);
    }
    if (track.after !== undefined) idList(track.after, `${label}.after`);
    if (!DOORS.includes(track.door)) errors.push(`${label}.door: must be one of ${DOORS.join(', ')}`);
    if (!isLine(track.playbook)) errors.push(`${label}.playbook: must be a single non-empty line`);
    for (const key of ['harden', 'merged']) {
      if (track[key] !== undefined && typeof track[key] !== 'boolean') errors.push(`${label}.${key}: must be a boolean`);
    }
    if (isHarden(track) && track.door !== 'fg') errors.push(`${label}: hardening requires door "fg"`);
    if (track.writes !== undefined) {
      if (!Array.isArray(track.writes)) errors.push(`${label}.writes: must be an array of repository paths`);
      else {
        for (const p of track.writes) {
          if (!isLine(p) || /^(?:[\\/~]|[A-Za-z]:)/.test(p.trim()) || p.split(/[\\/]/).includes('..')) {
            errors.push(`${label}.writes: must be relative to the repository root (${p})`);
          }
        }
      }
    }
    if (track.pr != null && (!Number.isInteger(track.pr) || track.pr < 1)) {
      errors.push(`${label}.pr: must be a pull request number or null`);
    }
    if (track.thread != null && !isLine(track.thread)) errors.push(`${label}.thread: must be a link or null`);
  });

  entries('gates', GATE_KEYS, (gate, label) => {
    if (!ID_RE.test(gate.id)) errors.push(`${label}.id: use letters, digits, ".", "_" or "-"`);
    if (!isText(gate.text)) errors.push(`${label}.text: must state a checkable condition`);
    idList(gate.tracks, `${label}.tracks`);
    if (gate.proof != null && typeof gate.proof !== 'string') errors.push(`${label}.proof: must be text or null`);
  });
  return errors;
}

/** One dependency cycle as an ID path, or null. Unknown predecessors are ignored here. */
export function findCycle(tracks) {
  const ids = new Set(tracks.map((t) => t.id));
  const waiting = new Map(tracks.map((t) => [t.id, new Set((t.after ?? []).filter((a) => ids.has(a)))]));
  const dependents = new Map();
  for (const [id, after] of waiting) {
    for (const a of after) dependents.set(a, [...(dependents.get(a) ?? []), id]);
  }
  const free = [...waiting].filter(([, after]) => !after.size).map(([id]) => id);
  while (free.length) {
    const done = free.pop();
    waiting.delete(done);
    for (const id of dependents.get(done) ?? []) {
      const after = waiting.get(id);
      after.delete(done);
      if (!after.size) free.push(id);
    }
  }
  if (!waiting.size) return null;
  // Every remaining track still waits on a remaining track, so walking back must revisit one.
  const path = [];
  let id = waiting.keys().next().value;
  while (!path.includes(id)) {
    path.push(id);
    [id] = waiting.get(id);
  }
  return [...path.slice(path.indexOf(id)), id];
}

function graphErrors({ cards, tracks, gates }) {
  const errors = [];
  const ids = new Set(tracks.map((t) => t.id));
  const used = new Set();
  const refs = (list, label) => {
    for (const id of list) {
      if (!ids.has(id)) errors.push(`${label}: unknown track "${id}"`);
    }
  };
  for (const t of tracks) refs(t.after ?? [], `track(${t.id}).after`);
  for (const c of cards.filter((x) => x.do)) {
    refs(c.do, `card(${c.id}).do`);
    for (const id of c.do) used.add(id);
  }
  for (const g of gates) {
    refs(g.tracks, `gate(${g.id}).tracks`);
    for (const id of g.tracks) used.add(id);
  }
  for (const t of tracks) {
    if (!used.has(t.id) && t.kind !== 'hygiene' && t.kind !== 'harden') {
      errors.push(`track(${t.id}): no card or gate uses it (or set kind to "hygiene" or "harden")`);
    }
  }
  const cycle = findCycle(tracks);
  if (cycle) errors.push(`tracks: dependency cycle ${cycle.join(' -> ')}`);
  return errors;
}

function knownMilestones(map) {
  return new Set(
    map.milestones
      ? map.milestones.map((m) => m.id)
      : map.items.map((i) => i.milestone).filter((m) => m !== undefined),
  );
}

function openCards(map, milestone) {
  return new Set(
    map.items.filter((i) => i.milestone === milestone && i.status !== 'verified').map((i) => i.id),
  );
}

/**
 * Verify every `was` against the base map, the current map and decisions.json. The base commit itself never moves, so
 * accepted renames are projected onto a copy of the base map and the drift checks run on that.
 */
function projectRenames(ledger, map, baseMap, decisions) {
  const errors = [];
  const renames = new Map();
  const entries = ledger.cards.filter((c) => c.was !== undefined);
  if (!entries.length) return { errors, baseMap };
  if (!baseMap) return { errors: ['cards: renames (was) cannot be verified without the design map at base'], baseMap };
  const now = new Map(map.items.map((i) => [i.id, i]));
  const base = new Set(baseMap.items.map((i) => i.id));
  const openBase = openCards(baseMap, ledger.milestone);
  const claimed = new Set();
  for (const { id, was, move } of entries) {
    const label = `card(${id}).was`;
    const problems = [];
    if (was === id) problems.push('must differ from the card ID');
    if (claimed.has(was)) problems.push(`"${was}" is already claimed by another card`);
    claimed.add(was);
    if (!openBase.has(was)) problems.push(`"${was}" was not an incomplete card of milestone "${ledger.milestone}" at base`);
    if (now.has(was)) problems.push(`"${was}" is still in the design map`);
    if (base.has(id)) problems.push(`"${id}" already named a card at base`);
    const item = now.get(id);
    if (!item) problems.push(`"${id}" is not in the design map`);
    else {
      if (item.renamed_from !== was) problems.push(`the map item must declare renamed_from "${was}"`);
      if (move !== undefined && item.milestone !== move) problems.push(`the renamed card is not in milestone "${move}" yet`);
    }
    if (!(decisions?.entries ?? []).some((d) => d.kind === 'changed' && d.item_ids?.includes(id))) {
      problems.push(`decisions.json needs a "changed" entry whose item_ids include "${id}"`);
    }
    if (problems.length) errors.push(...problems.map((p) => `${label}: ${p}`));
    else renames.set(was, id);
  }
  const items = baseMap.items.map((i) => (renames.has(i.id) ? { ...i, id: renames.get(i.id) } : i));
  return { errors, baseMap: { ...baseMap, items } };
}

function partitionErrors(ledger, map, baseMapAtCommit, decisions) {
  const { errors, baseMap } = projectRenames(ledger, map, baseMapAtCommit, decisions);
  const M = ledger.milestone;
  const milestones = knownMilestones(map);
  if (!milestones.has(M)) errors.push(`milestone: unknown milestone "${M}"`);

  const now = new Map(map.items.map((i) => [i.id, i]));
  const base = new Map((baseMap?.items ?? []).map((i) => [i.id, i]));
  const openNow = openCards(map, M);
  const openBase = baseMap ? openCards(baseMap, M) : new Set();
  const listed = new Set(ledger.cards.map((c) => c.id));
  const drift = (id, what, fix) => errors.push(`drift: card "${id}" ${what} since base. ${fix}`);

  for (const id of new Set([...openNow, ...openBase])) {
    if (listed.has(id)) continue;
    const item = now.get(id);
    if (openNow.has(id)) {
      if (baseMap && !openBase.has(id)) {
        const old = item.renamed_from;
        drift(id, `joined milestone "${M}"`, openBase.has(old) ? `Rename its ledger entry and add was: "${old}"` : 'Classify it in the ledger');
      }
      else errors.push(`card "${id}" is incomplete in milestone "${M}" but missing from the ledger`);
    } else if (!item) drift(id, 'was removed from the map', 'Re-lock base');
    else if (item.milestone !== M) drift(id, `moved to "${item.milestone}"`, 'Add a move entry or re-lock base');
    else drift(id, 'was completed', 'Add a do entry or re-lock base');
  }

  for (const entry of ledger.cards) {
    const { id } = entry;
    const item = now.get(id);
    if (entry.move !== undefined) {
      if (entry.move === M) errors.push(`card(${id}).move: must name a different milestone`);
      else if (!milestones.has(entry.move)) errors.push(`card(${id}).move: unknown milestone "${entry.move}"`);
    }
    if (!item) {
      if (base.has(id)) drift(id, 'was removed from the map', 'Drop the entry and re-lock base');
      else errors.push(`card(${id}): not in the design map`);
      continue;
    }
    if (entry.move !== undefined && item.milestone !== M) {
      if (base.has(id) && !openBase.has(id)) {
        errors.push(`card(${id}): was not an incomplete card of milestone "${M}" at base`);
      } else if (item.milestone !== entry.move) {
        errors.push(`card(${id}).move: expected milestone "${entry.move}", found "${item.milestone}"`);
      }
    } else if (item.milestone !== M) {
      errors.push(`card(${id}): belongs to milestone "${item.milestone}", not "${M}"`);
    } else if (item.status === 'verified' && !entry.do) {
      drift(id, 'was completed', 'Reclassify it as do');
    }
  }
  return errors;
}

/** Validate a ledger against the current map and decisions and, when available, the map at its base commit. */
export function validateLedger(ledger, map, baseMap = null, decisions = null) {
  const shape = shapeErrors(ledger);
  if (shape.length) return shape;
  const errors = graphErrors(ledger);
  if (ledger.project !== map.project.id) {
    errors.push(`project: ledger is for "${ledger.project}", repository is "${map.project.id}"`);
  }
  return [...errors, ...partitionErrors(ledger, map, baseMap, decisions)];
}

// ---------------------------------------------------------------------------
// Git and GitHub lookups
// ---------------------------------------------------------------------------

function loadBaseMap(root, base) {
  if (!resolveCommits(root, [base]).get(base)) {
    return { error: `base: "${base}" is not a commit in this repository${shallowHint(root)}` };
  }
  const path = `${base}:./${DESIGN_MAP_DIR}/map.json`;
  if (!runGit(root, ['cat-file', '-e', path]).ok) {
    return { warning: 'base has no design map, so drift since base was not checked' };
  }
  const shown = runGit(root, ['show', path]);
  try {
    if (!shown.ok) throw new Error(shown.stderr);
    const map = JSON.parse(shown.stdout);
    if (!Array.isArray(map?.items) || !map.items.every(isObject)) throw new Error('items must be an array of cards');
    return { map };
  } catch (err) {
    return { error: `base: cannot read the design map at ${base}: ${err.message}` };
  }
}

/** Remote-tracking default branch candidates as full refs, so a local branch of the same short name cannot shadow one. */
function remoteDefaultRefs(git) {
  const sym = git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  return [...(sym.ok ? [sym.stdout.trim()] : []), 'refs/remotes/origin/main', 'refs/remotes/origin/master'];
}

const commitOf = (git, rev) => {
  const res = git(['rev-parse', '--quiet', '--verify', `${rev}^{commit}`]);
  return res.ok ? res.stdout.trim() : null;
};

const isShallow = (git) => git(['rev-parse', '--is-shallow-repository']).stdout.trim() === 'true';

/** A probe must answer from local objects. In a partial clone, git would otherwise fetch what is missing. */
const localGit = (root) => (args) => runGit(root, args, { env: { GIT_NO_LAZY_FETCH: '1' } });

/**
 * Compare HEAD with the remote default branch as last fetched. Reads local refs only, so it works offline.
 * `state` is same, ahead, behind, diverged, unknown (not comparable here) or no-remote.
 */
export function checkHeadFreshness(root) {
  const git = localGit(root);
  const ref = remoteDefaultRefs(git).find((r) => commitOf(git, r));
  if (!ref) return { state: 'no-remote' };
  const head = commitOf(git, 'HEAD');
  const at = { head, upstream: ref.replace('refs/remotes/', ''), upstreamSha: commitOf(git, ref) };
  const counts = head && git(['rev-list', '--left-right', '--count', `HEAD...${ref}`]);
  if (!counts?.ok) return { state: 'unknown', ...at };
  const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
  if (ahead && behind) {
    // Cut history can hide the common ancestor, which makes an ordinary checkout look diverged.
    return { state: isShallow(git) ? 'unknown' : 'diverged', ...at, ahead, behind };
  }
  return { state: ahead ? 'ahead' : behind ? 'behind' : 'same', ...at, ahead, behind };
}

const short = (sha) => sha?.slice(0, 12) ?? 'no commit';

function describeFreshness({ state, head, upstream, upstreamSha, ahead, behind }) {
  const [local, remote] = [`Local HEAD (${short(head)})`, `${upstream} (${short(upstreamSha)})`];
  return {
    behind: `${local} is ${behind} commit(s) behind ${remote}`,
    diverged: `${local} has diverged from ${remote}: ${ahead} commit(s) ahead, ${behind} behind`,
    ahead: `${local} is ${ahead} commit(s) ahead of ${remote}`,
    unknown: `${local} cannot be compared with ${remote}, for example because the clone is shallow`,
  }[state];
}

const isStale = ({ state }) => state === 'behind' || state === 'diverged';
const catchUp = ({ state, upstream }) => (state === 'behind' ? 'run `git pull --ff-only`' : `rebase onto or merge ${upstream}`);

function freshnessWarnings(fresh) {
  if (isStale(fresh)) return [`${describeFreshness(fresh)}; ${catchUp(fresh)} to check against the latest default branch`];
  return fresh.state === 'unknown' ? [`${describeFreshness(fresh)}, so this checkout may be stale`] : [];
}

/**
 * Run a command with the staleness of its checkout known first. An old map is often why it fails, so errors carry the
 * warning too.
 */
export function withFreshness(dir, fn) {
  const fresh = checkHeadFreshness(resolveDesignMapDir(dir).root);
  try {
    return fn(fresh);
  } catch (err) {
    err.warnings = [...new Set([...freshnessWarnings(fresh), ...(err.warnings ?? [])])];
    throw err;
  }
}

export function assertCleanDesignMap(root, reason) {
  const status = runGit(root, ['status', '--porcelain', '--untracked-files=all', '--', DESIGN_MAP_DIR]);
  if (!status.ok) fail(`git status failed: ${status.stderr}`, 'GIT_FAILED');
  if (status.stdout.trim()) fail(`${DESIGN_MAP_DIR}/ has uncommitted changes, so ${reason}. Commit them first`, 'DIRTY_DESIGN_MAP');
}

const GH_TIMEOUT_MS = 30_000;

function defaultRunGh(args, { cwd }) {
  return execFileSync('gh', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: GH_TIMEOUT_MS,
  });
}

function ghJson(runGh, args, cwd) {
  try {
    return { data: JSON.parse(runGh(args, { cwd })) };
  } catch (err) {
    const detail = String(err?.stderr || err?.message || err).trim().split('\n')[0];
    return { error: `gh ${args[0]} ${args[1]} failed: ${detail}` };
  }
}

/** The last fetch may be old. Ask GitHub where the default branch is now. An unusable answer means unknown, not stale. */
function liveHeadWarnings(map, root, runGh) {
  const res = ghJson(runGh, ['api', `repos/${map.project.repo}/commits/HEAD`], root);
  if (res.error) return [`the live default branch was not checked: ${res.error}`];
  const sha = res.data?.sha;
  if (typeof sha !== 'string' || !FULL_COMMIT_RE.test(sha)) return [];
  const git = localGit(root);
  if (git(['merge-base', '--is-ancestor', sha, 'HEAD']).ok) return [];
  const live = `the default branch of ${map.project.repo} is at ${short(sha)} on GitHub`;
  if (isShallow(git)) return [`${live}, and this shallow clone cannot tell whether local HEAD contains it; run \`git fetch --unshallow\``];
  return [`${live}, which local HEAD does not contain; run \`git pull --ff-only\``];
}

/**
 * The default branch that --final scores, or null. With no remote ref, main wins over master in a fixed order: letting
 * the checked-out branch decide would let a leftover master pass. Falling back to HEAD would let any checkout
 * approve itself.
 */
function resolveFinalRef(root) {
  const git = (args) => runGit(root, args);
  for (const ref of [...remoteDefaultRefs(git), 'refs/heads/main', 'refs/heads/master']) {
    const sha = commitOf(git, ref);
    if (sha) return { ref, sha };
  }
  return null;
}

/** An adopted QA contract must be proven at the final commit: every offline scenario plus the capped release journeys. */
function qaFinalErrors(root, targetRef, { gh, runGh }, warnings) {
  // The target decides too, or a checkout from before the adoption would skip the proof.
  const adopted = existsSync(join(root, QA_CONFIG_PATH)) || runGit(root, ['cat-file', '-e', `${targetRef}:./${QA_CONFIG_PATH}`]).ok;
  if (!adopted) return [];
  let res;
  try {
    res = checkCoverage(root, { target: targetRef, scope: 'release', gh, runGh });
  } catch (err) {
    return [`final: cannot check QA receipts: ${err.message}`];
  }
  warnings.push(...res.warnings);
  return [
    ...res.missing.map((s) => `final: QA scenario "${s.id}" [${s.lane}] ${s.reason}`),
    ...res.verdicts.filter((v) => v.state !== 'PASS')
      .map((v) => `final: QA scenario "${v.id}" [${v.lane}] is ${v.state} at ${v.sha.slice(0, 12)}, not PASS`),
  ];
}

function finalErrors(ledger, map, root, lookup, warnings) {
  const errors = [];
  const items = new Map(map.items.map((i) => [i.id, i]));
  const hint = shallowHint(root);
  const target = resolveFinalRef(root);
  if (!target) return ['final: no default branch found (origin/HEAD, main or master). Run `git remote set-head origin --auto`'];
  const targetRef = target.ref;
  try {
    assertCleanDesignMap(root, 'the checked map is not the committed one');
  } catch (err) {
    errors.push(`final: ${err.message}`);
  }
  const head = commitOf((args) => runGit(root, args), 'HEAD');
  if (head !== target.sha) {
    errors.push(`final: HEAD (${short(head)}) is not ${targetRef} (${short(target.sha)}). Run \`git pull --ff-only\` on the default branch, or pass --dir <worktree> at that commit`);
  }
  for (const entry of ledger.cards) {
    const item = items.get(entry.id);
    if (!item) continue;
    if (entry.do) {
      if (item.status !== 'verified') errors.push(`final: card "${entry.id}" is ${item.status}, not verified`);
      else if (!runGit(root, ['merge-base', '--is-ancestor', item.proof.commit, targetRef]).ok) {
        errors.push(`final: proof ${item.proof.commit} of card "${entry.id}" is not in the history of ${targetRef}${hint}`);
      }
    } else if (entry.move && item.milestone !== entry.move) {
      errors.push(`final: card "${entry.id}" has not moved to "${entry.move}"`);
    }
  }
  const shaProofs = [];
  for (const gate of ledger.gates) {
    const proof = gate.proof?.trim();
    if (!proof) errors.push(`final: gate "${gate.id}" has no proof`);
    else if (COMMIT_RE.test(proof.toLowerCase())) shaProofs.push([gate.id, proof.toLowerCase()]);
  }
  const commits = resolveCommits(root, shaProofs.map(([, sha]) => sha));
  for (const [id, sha] of shaProofs) {
    if (!commits.get(sha)) {
      errors.push(`final: proof ${sha} of gate "${id}" is not a commit in this repository${hint}`);
    } else if (!runGit(root, ['merge-base', '--is-ancestor', sha, targetRef]).ok) {
      errors.push(`final: proof ${sha} of gate "${id}" is not in the history of ${targetRef}${hint}`);
    }
  }
  errors.push(...qaFinalErrors(root, targetRef, lookup, warnings));
  return errors;
}

// ---------------------------------------------------------------------------
// Warnings: coordination hints that never fail the check
// ---------------------------------------------------------------------------

/** Literal directory or file a write scope covers. Anything from the first glob segment on is dropped. */
function writeScope(path) {
  const segments = normalizeRepoPath(path).split('/').filter((s) => s && s !== '.');
  const glob = segments.findIndex((s) => /[*?[{]/.test(s));
  return (glob === -1 ? segments : segments.slice(0, glob)).join('/');
}

export function writesOverlap(a, b) {
  const [x, y] = [writeScope(a), writeScope(b)];
  return !x || !y || x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

function overlapping(writes, others) {
  return writes.filter((w) => others.some((o) => writesOverlap(w, o)));
}

function writeWarnings(tracks) {
  const warnings = [];
  const open = tracks.filter((t) => !t.merged && t.writes?.length);
  for (const [i, a] of open.entries()) {
    for (const b of open.slice(i + 1)) {
      const shared = overlapping(a.writes, b.writes);
      if (shared.length) warnings.push(`tracks ${a.id} and ${b.id} both write ${shared.join(', ')}`);
    }
  }
  return warnings;
}

function githubWarnings(ledger, map, root, runGh) {
  const warnings = [];
  const repo = ghJson(runGh, ['repo', 'view', map.project.repo, '--json', 'deleteBranchOnMerge'], root);
  if (repo.data?.deleteBranchOnMerge === false) {
    warnings.push(`${map.project.repo} keeps merged PR branches. Enable "Automatically delete head branches" (delete_branch_on_merge) in the GitHub repository settings`);
  }
  const prs = ghJson(runGh, [
    'pr', 'list', '--repo', map.project.repo, '--state', 'open', '--limit', '200', '--json', 'number,files',
  ], root);
  if (prs.error) warnings.push(prs.error);
  for (const track of ledger.tracks.filter((t) => !t.merged && t.writes?.length)) {
    for (const pr of prs.data ?? []) {
      if (pr.number === track.pr) continue;
      const shared = overlapping(track.writes, (pr.files ?? []).map((f) => f.path));
      if (shared.length) warnings.push(`track ${track.id} writes ${shared.join(', ')}, which open PR #${pr.number} changes`);
    }
  }

  const listed = new Set(ledger.cards.map((c) => c.id));
  for (const item of map.items.filter((i) => listed.has(i.id))) {
    const release = map.milestones?.find((m) => m.id === item.milestone);
    const titles = release?.github_milestone
      ? [release.github_milestone]
      : [release?.version, release?.label, item.milestone].filter(Boolean);
    const states = [];
    for (const number of item.issues) {
      const res = ghJson(runGh, [
        'issue', 'view', String(number), '--repo', item.target_repo, '--json', 'state,milestone',
      ], root);
      if (res.error) {
        warnings.push(`card ${item.id}: issue #${number}: ${res.error}`);
        continue;
      }
      states.push(res.data.state);
      const title = res.data.milestone?.title;
      if (!titles.includes(title)) {
        warnings.push(`card ${item.id}: issue #${number} has GitHub milestone "${title ?? 'none'}", expected "${titles[0]}"`);
      }
      if (item.status === 'verified' && res.data.state === 'OPEN') {
        warnings.push(`card ${item.id} is verified but issue #${number} is still open`);
      }
    }
    if (item.status !== 'verified' && states.length && states.every((s) => s === 'CLOSED')) {
      warnings.push(`card ${item.id} is ${item.status} but all its issues are closed`);
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export function initGoal(dir = process.cwd(), {
  milestone, ledger, force = false, allowStaleHead = false, now = new Date(),
} = {}) {
  return withFreshness(dir, (fresh) => seedLedger(dir, fresh, { milestone, ledger, force, allowStaleHead, now }));
}

function seedLedger(dir, fresh, { milestone, ledger, force, allowStaleHead, now }) {
  const loaded = loadDesignMap(dir);
  const { root, map } = loaded;
  checkLoadedDesignMap(loaded);
  const path = resolveLedgerPath(ledger, map.project.id);
  if (!isText(milestone)) fail('goal init requires --milestone <id>', 'MISSING_MILESTONE');
  const milestones = knownMilestones(map);
  if (!milestones.has(milestone)) {
    fail(`Unknown milestone "${milestone}". Known: ${[...milestones].join(', ') || 'none'}`, 'UNKNOWN_MILESTONE');
  }
  const present = ledgerPresent(path);
  if (present && !force) fail(`Goal ledger already exists: ${path} (use --force to replace it)`, 'LEDGER_EXISTS');
  if (present === 'dangling') failDangling(path);
  const base = runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const sha = base.stdout.trim();
  if (!base.ok || !FULL_COMMIT_RE.test(sha)) fail(`Cannot read HEAD of the target repository: ${base.stderr}`, 'GIT_FAILED');

  assertCleanDesignMap(root, 'the base commit would not match the map the cards come from');
  if (isStale(fresh) && !allowStaleHead) {
    const fix = catchUp(fresh);
    fail(`${describeFreshness(fresh)}. ${fix[0].toUpperCase()}${fix.slice(1)} first or pass --allow-stale-head.`, 'STALE_HEAD');
  }

  const data = {
    version: GOAL_VERSION,
    project: map.project.id,
    milestone,
    base: sha,
    cards: [...openCards(map, milestone)].map((id) => ({ id, do: [] })),
    tracks: [],
    gates: [],
  };
  const backup = present
    ? copyToArchive(path, { project: map.project.id, suffix: '-pre-force', now })
    : null;
  writePrivateJson(path, data);
  return {
    path, milestone, base: sha, cards: data.cards.length, ledger: data, backup,
    warnings: fresh.state === 'ahead'
      ? [`${describeFreshness(fresh)}, so the ledger base is not on the default branch yet`]
      : freshnessWarnings(fresh),
  };
}

/**
 * Move the active ledger into the archive. Neither the ledger nor the map is validated, because a ledger is usually
 * archived after the map has moved on from it.
 */
export function archiveGoal(dir = process.cwd(), { ledger, label, now = new Date() } = {}) {
  if (label !== undefined && (typeof label !== 'string' || !LABEL_RE.test(label) || label.includes('..'))) {
    fail('--label: use 1 to 64 letters, digits, ".", "_" or "-", without ".."', 'USAGE');
  }
  let project = null;
  try {
    const map = readJsonFile(join(resolveDesignMapDir(dir).dir, 'map.json'), `${DESIGN_MAP_DIR}/map.json`);
    project = map?.project?.id;
    if (!ledger && !(typeof project === 'string' && ID_RE.test(project))) {
      fail(`${DESIGN_MAP_DIR}/map.json has no usable project.id, so pass --ledger <path>`, 'INVALID_PROJECT');
    }
  } catch (err) {
    // The map only locates the default ledger and helps name the archive.
    if (!ledger) throw err;
  }
  const path = resolveLedgerPath(ledger, project);
  const present = ledgerPresent(path);
  if (!present) fail(`Goal ledger not found: ${path}`, 'LEDGER_NOT_FOUND');
  if (present === 'dangling') failDangling(path);
  const archived = copyToArchive(path, { project, suffix: label === undefined ? '' : `_${label}`, now });
  rmSync(path);
  return { path, archived };
}

/** Load and validate everything. Throws VALIDATION_FAILED when any hard invariant breaks. */
function openGoal(dir, options) {
  return withFreshness(dir, (fresh) => loadGoal(dir, fresh, options));
}

function loadGoal(dir, fresh, { ledger: ledgerPath, final = false, gh = false, runGh = defaultRunGh } = {}) {
  const loaded = loadDesignMap(dir);
  const { root, map } = loaded;
  checkLoadedDesignMap(loaded);
  const path = resolveLedgerPath(ledgerPath, map.project.id);
  const ledger = readJsonFile(path, `goal ledger ${path}`);

  const warnings = freshnessWarnings(fresh);
  const errors = [];
  let baseMap = null;
  const repo = probeGitRepo(root);
  if (repo === 'repo') {
    if (gh) warnings.push(...liveHeadWarnings(map, root, runGh));
    if (typeof ledger?.base === 'string' && COMMIT_RE.test(ledger.base)) {
      const base = loadBaseMap(root, ledger.base);
      baseMap = base.map ?? null;
      if (base.error) errors.push(base.error);
      if (base.warning) warnings.push(base.warning);
    }
  } else if (repo === 'no-git' || final) {
    errors.push(repo === 'no-git' ? 'git is required but not installed' : 'final: target is not a git repository');
  } else {
    warnings.push('target is not a git repository, so drift since base was not checked');
  }

  errors.push(...validateLedger(ledger, map, baseMap, loaded.decisions));
  if (final && repo === 'repo' && !shapeErrors(ledger).length) {
    if (!ledger.cards.length && !ledger.gates.length) warnings.push('empty ledger: no cards or gates to verify');
    errors.push(...finalErrors(ledger, map, root, { gh, runGh }, warnings));
  }
  const readMerge = mergeReader({ map, root }, { gh, runGh });
  let mergedCount = 0;
  if (!errors.length) {
    for (const t of ledger.tracks) {
      const m = readMerge(t);
      if (m.merged) mergedCount++;
      if (gh && t.merged && !m.merged) {
        errors.push(`track "${t.id}" is marked merged in ledger but GitHub reports not merged${m.problem ? ` (${m.problem})` : ''}`);
      } else if (gh && final && t.pr != null && !m.merged) {
        errors.push(`final: track "${t.id}" PR #${t.pr} is not merged on GitHub${m.problem ? ` (${m.problem})` : ''}`);
      }
    }
    warnings.push(...writeWarnings(ledger.tracks));
    for (const g of ledger.gates) {
      if (!g.tracks.length) warnings.push(`gate ${g.id} is linked to no track, so no brief will mention it`);
    }
    if (final) {
      for (const t of ledger.tracks) {
        if (!readMerge(t).merged) warnings.push(`track ${t.id} is not merged`);
      }
    }
    if (gh) warnings.push(...githubWarnings(ledger, map, root, runGh));
  }
  if (errors.length) {
    fail(
      `Goal check failed (${errors.length} issue${errors.length === 1 ? '' : 's'}):\n${errors.map((e) => `  - ${e}`).join('\n')}`,
      'VALIDATION_FAILED',
      { issues: errors, warnings },
    );
  }
  return { ...loaded, path, ledger, warnings, mergedCount };
}

export function checkGoal(dir = process.cwd(), options = {}) {
  const { map, ledger, warnings, mergedCount } = openGoal(dir, options);
  const verified = new Set(map.items.filter((i) => i.status === 'verified').map((i) => i.id));
  const doing = ledger.cards.filter((c) => c.do);
  return {
    project: map.project.name,
    milestone: ledger.milestone,
    final: Boolean(options.final),
    cards: {
      total: ledger.cards.length,
      do: doing.length,
      done: doing.filter((c) => verified.has(c.id)).length,
      move: ledger.cards.filter((c) => c.move).length,
      external: ledger.cards.filter((c) => c.external).length,
    },
    tracks: { total: ledger.tracks.length, merged: mergedCount },
    gates: { total: ledger.gates.length, proven: ledger.gates.filter((g) => isText(g.proof)).length },
    warnings,
  };
}

export function formatGoalCheck(res) {
  const { cards, tracks, gates } = res;
  return [
    `[${res.project}] goal ${res.final ? 'FINAL OK' : 'OK'}`,
    `milestone ${res.milestone}`,
    `cards ${cards.total} (done ${cards.done}/${cards.do}, move ${cards.move}, external ${cards.external})`,
    `tracks merged ${tracks.merged}/${tracks.total}`,
    `gates proven ${gates.proven}/${gates.total}`,
  ].join(' · ');
}

/** Decide whether a track landed, from GitHub when asked, otherwise from the ledger flag. */
function mergeReader({ map, root }, { gh = false, runGh = defaultRunGh }) {
  const cache = new Map();
  return (track) => {
    if (!gh) return { merged: track.merged === true };
    if (track.pr == null) {
      return { merged: false, problem: track.merged ? 'marked merged but has no PR to verify' : undefined };
    }
    if (!cache.has(track.pr)) {
      const res = ghJson(runGh, ['pr', 'view', String(track.pr), '--repo', map.project.repo, '--json', 'state'], root);
      cache.set(track.pr, res.error ? { problem: res.error } : { state: res.data?.state });
    }
    const { state, problem } = cache.get(track.pr);
    if (problem) return { merged: false, problem };
    if (state === 'CLOSED') return { merged: false, problem: `PR #${track.pr} was closed without merging` };
    return { merged: state === 'MERGED' };
  };
}

export function nextTracks(dir = process.cwd(), options = {}) {
  // Only merge state needs GitHub here. The slower issue and overlap warnings belong to `goal check --gh`.
  const goal = openGoal(dir, { ...options, gh: false, final: false });
  const { map, decisions, ledger, warnings } = goal;
  if (options.gh) warnings.push(...liveHeadWarnings(map, goal.root, options.runGh ?? defaultRunGh));
  const readMerge = mergeReader(goal, options);
  const byId = new Map(ledger.tracks.map((t) => [t.id, t]));
  const items = new Map(map.items.map((i) => [i.id, i]));
  const out = { milestone: ledger.milestone, ready: [], in_flight: [], blocked: [], merged: [], warnings };

  for (const track of ledger.tracks) {
    const own = readMerge(track);
    if (own.merged) {
      out.merged.push(track.id);
      continue;
    }
    if (!own.problem && (track.pr != null || track.thread != null)) {
      out.in_flight.push({ id: track.id, pr: track.pr ?? null, thread: track.thread ?? null });
      continue;
    }
    const cards = ledger.cards.filter((c) => c.do?.includes(track.id)).map((c) => c.id);
    const reasons = own.problem ? [own.problem] : [];
    for (const id of track.after ?? []) {
      const before = readMerge(byId.get(id));
      if (!before.merged) reasons.push(`waiting on ${id}${before.problem ? ` (${before.problem})` : ''}`);
    }
    if (!isPrep(track)) {
      for (const id of cards) {
        if (effectiveDialogue(items.get(id), decisions.entries) !== 'aligned') reasons.push(`card ${id} needs dialogue`);
      }
    }
    if (reasons.length) out.blocked.push({ id: track.id, reasons });
    else {
      out.ready.push({
        id: track.id, door: track.door, playbook: track.playbook, harden: isHarden(track), cards, writes: track.writes ?? [],
      });
    }
  }
  return out;
}

export function formatNext(res) {
  const section = (title, rows) => [`${title} (${rows.length})`, ...rows.map((r) => `  ${r}`)];
  return [
    ...section('Ready', res.ready.map((t) =>
      `${t.id} · ${t.door}/${t.playbook}${t.harden ? ' · harden' : ''} · ${t.cards.join(', ') || 'no cards'}`)),
    ...section('In flight', res.in_flight.map((t) => `${t.id} · ${t.pr ? `PR #${t.pr}` : t.thread}`)),
    ...section('Blocked', res.blocked.map((t) => `${t.id} · ${t.reasons.join('; ')}`)),
    ...section('Merged', res.merged),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Launch brief
// ---------------------------------------------------------------------------

export function defaultBlocklistPath() {
  return join(homedir(), '.config/daedalus/private-terms.txt');
}

/** One private term per line. Blank lines and lines starting with "#" are ignored. */
export function loadBlocklist(path) {
  const file = resolve(expandHome(path ?? defaultBlocklistPath()));
  if (!existsSync(file)) {
    // The default is optional. A list the caller named must exist, or the gate would pass unchecked.
    if (path !== undefined) fail(`Blocklist not found: ${file}`, 'MISSING_FILE');
    return [];
  }
  return readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

/** Report where private text appears without repeating it, so the error itself is safe to paste. */
export function findPrivateLeaks(text, terms = []) {
  const termRes = terms.map((term) => {
    const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // "node-1" must not match "node-10", yet still match "node-1.local" or a term glued to Korean particles.
    return new RegExp(`(?<![A-Za-z0-9])${literal}(?![A-Za-z0-9])`, 'i');
  });
  const leaks = [];
  for (const [i, line] of text.split(/\r\n|\r|\n/).entries()) {
    if (PRIVATE_RE.test(line)) leaks.push(`line ${i + 1}: private link, path, domain or email`);
    if (termRes.some((re) => re.test(line))) leaks.push(`line ${i + 1}: blocklisted term`);
  }
  return leaks;
}

const COOK_PLAYBOOKS = new Set(['feature', 'prototype', 'visual-parity']);
const PERF_PLAYBOOKS = new Set(['perf-issue', 'hillclimb']);

/** The door line plus the dispatch profile that matches the track's shape. Hardening wins over the playbook. */
function routingLines(track) {
  if (track.door !== 'fg') {
    return [
      `Door / Playbook: invoke ${track.door} (read-only).`,
      '',
      'Dispatch profile: read-only blind',
      '- Start from symptoms and evidence, with zero leading guesses.',
      '- Cite observed code and output directly. Make zero repository edits.',
    ];
  }
  if (isHarden(track)) {
    return [
      'Door / Playbook: invoke fg, harden, devkit, and benchmark-checklist (no net-new features mixed in).',
      '',
      'Dispatch profile: execution-floor + harden',
      '- Full strength: no hedging, no band-aids.',
      '- Do the physical and algorithmic ceiling arithmetic, and delete production code for a net-negative LOC.',
      '- Turn past fixes into property tests, and prove or break implicit invariants.',
      '- Empirical proof is mandatory.',
    ];
  }
  const matching = `(read the matching playbook "${track.playbook}" before coding)`;
  if (COOK_PLAYBOOKS.has(track.playbook)) {
    return [
      `Door / Playbook: invoke fg, cook, and devkit ${matching}.`,
      '',
      'Dispatch profile: execution-floor + cook',
      '- Full strength: no hedging, no band-aids that hide root causes.',
      '- Bones first: ship runnable working slices and cut overcooking.',
      '- On UI/UX exploration, discard the obvious cliché defaults first.',
      '- Empirical proof is mandatory. For UI, capture screenshots and inspect them visually.',
    ];
  }
  if (PERF_PLAYBOOKS.has(track.playbook)) {
    return [
      `Door / Playbook: invoke fg, devkit, and benchmark-checklist ${matching}.`,
      '',
      'Dispatch profile: execution-floor + perf',
      '- Full strength: no band-aids or caches that hide root causes.',
      '- Profile the real limiter and do the physical ceiling math ("why not 2x?").',
      '- Vetted before/after empirical proof is mandatory.',
    ];
  }
  return [
    `Door / Playbook: invoke fg and devkit ${matching}.`,
    '',
    'Dispatch profile: execution-floor',
    '- Full strength: no hedging.',
    '- Fix root causes directly: no band-aids, retries, or swallowed errors.',
    '- Stay inside the write scope: no unrelated refactors.',
    '- Empirical proof is mandatory.',
  ];
}

function adrPointers(root, adrs) {
  const files = ADR_DIRS.filter((d) => existsSync(join(root, d)))
    .flatMap((d) => readdirSync(join(root, d)).sort().map((f) => `${d}/${f}`));
  return adrs.map((n) => {
    const file = files.find((f) => basename(f).startsWith(`${n}-`) && f.endsWith('.md'));
    return file ? `\`${file}\`` : `ADR ${n}`;
  });
}

/** The scenarios already linked to the track's cards. Empty when the repository has not opted in to QA. */
function qaLines(root, track, ids) {
  if (!ids.size || !existsSync(join(root, QA_CONFIG_PATH))) return [];
  const linked = qaScenarios(loadQa(root)).filter(({ scenario }) => scenario.cards.some((id) => ids.has(id)));
  return [
    '## QA scenarios',
    '',
    ...linked.map(({ feature, scenario: s }) =>
      `- \`${s.id}\` (${s.tier}, lane \`${s.lane}\`${s.core ? ', core' : ''}${s.gap ? ', open gap' : ''}) in \`${QA_FEATURES_DIR}/${feature}.json\``),
    ...(linked.length ? [] : ['- No scenario links these cards yet.']),
    ...(track.door === 'fg' ? [
      '',
      'Co-ship rule: a change to user-facing behavior of these cards lands in the same PR as the offline scenario that proves it through the shipped entry point.',
      'Before the PR, run `daedalus qa due --base <ref>` and `daedalus qa run --base <ref>` on the final commit.',
    ] : []),
    '',
  ];
}

export function renderGoalBrief(trackId, { root: dir = process.cwd(), ledger: ledgerPath, blocklist } = {}) {
  const { root, map, decisions, evidence, ledger } = openGoal(dir, { ledger: ledgerPath });
  const track = ledger.tracks.find((t) => t.id === trackId);
  if (!track) fail(`Unknown goal track: ${trackId}`, 'UNKNOWN_TRACK');

  const ids = new Set(ledger.cards.filter((c) => c.do?.includes(track.id)).map((c) => c.id));
  const items = map.items.filter((i) => ids.has(i.id));
  const gates = ledger.gates.filter((g) => g.tracks.includes(track.id));
  const writes = track.writes ?? [];
  const lines = [
    ...routingLines(track),
    '',
    `# Track ${track.id}`,
    '',
    `- **Repository:** \`${map.project.repo}\``,
    `- **Milestone:** \`${ledger.milestone}\``,
    `- **Playbook:** ${track.playbook}`,
    `- **After:** ${track.after?.join(', ') || 'none'}`,
    '',
    '## Write scope',
    '',
    ...(track.door === 'fg'
      ? writes.length
        ? writes.map((w) => `- \`${w}\``)
        : ['- No scope declared. Stay inside the live paths of the cards below.']
      : ['- Read-only. Do not edit files.']),
    '',
    '## Gates',
    '',
    ...(gates.length ? gates.map((g) => `- [ ] **${g.id}:** ${g.text}`) : ['- none']),
    '',
    ...qaLines(root, track, ids),
    '## Sources of truth',
    '',
    `Read these from the current checkout. Where this brief and the files differ, the files win.`,
    '',
  ];
  for (const item of items) {
    const linked = collectLinkedDecisions(item, decisions.entries).map((d) => d.id).filter(Boolean);
    lines.push(
      `- \`${item.id}\``,
      `  - Card: \`${DESIGN_MAP_DIR}/map.json\``,
      `  - Decisions: ${linked.length ? `\`${DESIGN_MAP_DIR}/decisions.json\` (${linked.join(', ')})` : 'none'}`,
      `  - ADRs: ${adrPointers(root, item.adrs).join(', ') || 'none'}`,
      `  - Evidence: ${item.evidence.map((e) => `\`${DESIGN_MAP_DIR}/evidence/${e}.json\``).join(', ') || 'none'}`,
    );
  }
  if (!items.length) lines.push('- No cards mapped. The gates above define done.');
  for (const item of items) {
    lines.push('', '---', '', formatBrief(item, {
      engine: map.engines.find((e) => e.id === item.engine),
      milestones: map.milestones,
      evidenceMap: evidence,
      decisionsEntries: decisions.entries,
      format: track.door === 'fg' ? 'agent' : 'issue',
    }).trimEnd());
  }

  const brief = `${lines.join('\n')}\n`;
  const leaks = findPrivateLeaks(brief, loadBlocklist(blocklist));
  if (leaks.length) {
    fail(
      `Brief for ${track.id} withheld, it contains private text:\n${leaks.map((l) => `  - ${l}`).join('\n')}`,
      'PRIVATE_LEAK',
      { issues: leaks },
    );
  }
  return brief;
}
