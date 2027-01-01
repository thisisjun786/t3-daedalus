import { createPublicKey } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { escapeMdCell } from './build.mjs';
import { checkAllowedKeys, checkText, isPlainObject, probeGitRepo, runGit, shallowHint } from './check.mjs';
import { DESIGN_MAP_DIR, DesignMapError, PRIVATE_RE, normalizeRepoPath, readJsonFile } from './schema.mjs';

export const QA_VERSION = 1;
export const QA_DIR = `${DESIGN_MAP_DIR}/qa`;
export const QA_CONFIG_PATH = `${QA_DIR}/config.json`;
export const QA_FEATURES_DIR = `${QA_DIR}/features`;
export const DEFAULT_RELEASE_CAP = 8;

export const QA_PROOFS = ['ci', 'signed'];
export const QA_ENTRIES = ['cli', 'http', 'ui', 'package'];
// Strongest first. Moving a scenario to the right is a downgrade.
export const QA_TIERS = ['offline', 'live', 'manual'];

const CONFIG_KEYS = new Set(['version', 'lanes', 'signers', 'global_paths', 'release_cap', 'grandfathered']);
const LANE_KEYS = new Set(['proof', 'runner', 'timeout_s']);
const SIGNER_KEYS = new Set(['id', 'public_key', 'lanes']);
const FEATURE_KEYS = new Set(['name', 'reach', 'gotchas', 'scenarios']);
const SCENARIO_KEYS = new Set([
  'id', 'title', 'cards', 'entry', 'tier', 'lane', 'core', 'requires_engines', 'input', 'expect', 'gap',
]);
const GAP_KEYS = new Set(['owner', 'expected_failure']);
const EXPECTED_FAILURE_KEYS = new Set(['error', 'pattern', 'exit']);

export const QA_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FEATURE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SCENARIO_ID_RE = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const FEATURE_FILE_RE = /^\.design-map\/qa\/features\/([^/]+)\.json$/;
const MAX_TEXT = 500;
const MAX_TIMEOUT_S = 86_400;

const list = (value) => (Array.isArray(value) ? value : []);
/** Safe to interpolate whatever JSON put there. */
const show = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
const isText = (value) => typeof value === 'string' && value.trim().length > 0;
const proofOf = (qa, lane) => (isPlainObject(qa?.config?.lanes) && Object.hasOwn(qa.config.lanes, lane) ? qa.config.lanes[lane]?.proof : undefined);

function fail(message, code = 'QA_FAILED') {
  throw new DesignMapError(message, { code });
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

/** Read the contract from disk. Null when the repository has not opted in. */
export function loadQa(root) {
  const dir = resolve(root, QA_FEATURES_DIR);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
  const config = existsSync(resolve(root, QA_CONFIG_PATH))
    ? readJsonFile(resolve(root, QA_CONFIG_PATH), QA_CONFIG_PATH)
    : undefined;
  if (config === undefined && !files.length) return null;
  return {
    config,
    features: files.map((file) => ({
      id: file.slice(0, -'.json'.length),
      data: readJsonFile(resolve(dir, file), `${QA_FEATURES_DIR}/${file}`),
    })),
  };
}

/** Every readable scenario with the feature that declares it. Tolerates invalid files. */
export function qaScenarios(qa) {
  return list(qa?.features).flatMap(({ id: feature, data }) =>
    list(data?.scenarios)
      .filter((s) => isPlainObject(s) && typeof s.id === 'string')
      .map((scenario) => ({ feature, scenario })));
}

const linksTo = (scenario, cardId) => list(scenario.cards).includes(cardId);
const cardsOf = (map) => list(map?.items).filter((x) => isPlainObject(x) && typeof x.id === 'string');

// ---------------------------------------------------------------------------
// Static validation
// ---------------------------------------------------------------------------

/** The file holds public, committed text. Keys and nested values count too. */
function checkPrivate(value, label, errors) {
  if (typeof value === 'string') {
    if (PRIVATE_RE.test(value)) errors.push(`${label}: contains forbidden private path, domain, or email`);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (PRIVATE_RE.test(key)) errors.push(`${label}: contains forbidden private path, domain, or email`);
      checkPrivate(child, `${label}.${key}`, errors);
    }
  }
}

function checkTextList(value, label, errors, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && !value.length)) {
    errors.push(`${label}: must be ${allowEmpty ? 'an' : 'a non-empty'} array`);
    return;
  }
  for (const [i, x] of value.entries()) checkText(x, MAX_TEXT, `${label}[${i}]`, errors);
}

function checkUnique(values, label, errors) {
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) errors.push(`${label}: duplicate entry "${show(value)}"`);
    seen.add(value);
  }
}

function isEd25519Spki(value) {
  if (typeof value !== 'string') return false;
  try {
    const der = Buffer.from(value, 'base64');
    return der.toString('base64') === value &&
      createPublicKey({ key: der, format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

function checkGlobalPath(value, label, errors) {
  checkText(value, MAX_TEXT, label, errors);
  if (!isText(value)) return;
  const path = posix.normalize(normalizeRepoPath(value));
  if (/^[\\/]/.test(value.trim()) || path === '.' || path === '..' || path.startsWith('../')) {
    errors.push(`${label}: must be a path or glob inside the repository`);
  }
  // Unsupported syntax would never match, which silently disables the full-suite fallback.
  if (/^!|[{}]/.test(path)) errors.push(`${label}: supports only the *, ** and ? wildcards`);
}

function checkConfig(config, { cards, errors }) {
  const at = 'qa/config.json';
  if (!isPlainObject(config)) {
    errors.push(`${at}: must be a JSON object`);
    return;
  }
  checkAllowedKeys(config, CONFIG_KEYS, at, errors);
  if (config.version !== QA_VERSION) errors.push(`${at}.version: must be ${QA_VERSION}`);

  if (!isPlainObject(config.lanes) || !Object.keys(config.lanes).length) {
    errors.push(`${at}.lanes: must be a non-empty object`);
  } else {
    for (const [id, lane] of Object.entries(config.lanes)) {
      const label = `${at}.lanes.${id}`;
      if (!QA_SLUG_RE.test(id)) errors.push(`${label}: lane ID must be kebab-case`);
      if (!isPlainObject(lane)) {
        errors.push(`${label}: must be an object`);
        continue;
      }
      checkAllowedKeys(lane, LANE_KEYS, label, errors);
      if (!QA_PROOFS.includes(lane.proof)) errors.push(`${label}.proof: must be one of ${QA_PROOFS.join(', ')}`);
      if (lane.runner !== 'prompt') {
        if (!Array.isArray(lane.runner)) errors.push(`${label}.runner: must be "prompt" or a non-empty argument array`);
        else checkTextList(lane.runner, `${label}.runner`, errors);
      }
      if (lane.timeout_s !== undefined && !(Number.isInteger(lane.timeout_s) && lane.timeout_s > 0 && lane.timeout_s <= MAX_TIMEOUT_S)) {
        errors.push(`${label}.timeout_s: must be a positive integer up to ${MAX_TIMEOUT_S}`);
      }
    }
  }

  for (const key of ['signers', 'global_paths', 'grandfathered']) {
    if (config[key] !== undefined && !Array.isArray(config[key])) errors.push(`${at}.${key}: must be an array`);
  }
  for (const [i, signer] of list(config.signers).entries()) {
    const label = `${at}.signers[${i}]`;
    if (!isPlainObject(signer)) {
      errors.push(`${label}: must be an object`);
      continue;
    }
    checkAllowedKeys(signer, SIGNER_KEYS, label, errors);
    if (typeof signer.id !== 'string' || !QA_SLUG_RE.test(signer.id)) errors.push(`${label}.id: must be kebab-case`);
    if (!isEd25519Spki(signer.public_key)) errors.push(`${label}.public_key: must be a base64 SPKI Ed25519 public key`);
    checkTextList(signer.lanes, `${label}.lanes`, errors);
    for (const lane of list(signer.lanes)) {
      if (!Object.hasOwn(config.lanes ?? {}, lane)) errors.push(`${label}.lanes: unknown lane "${show(lane)}"`);
    }
  }
  checkUnique(list(config.signers).map((s) => s?.id), `${at}.signers`, errors);

  for (const [i, path] of list(config.global_paths).entries()) checkGlobalPath(path, `${at}.global_paths[${i}]`, errors);

  if (config.release_cap !== undefined && !(Number.isInteger(config.release_cap) && config.release_cap > 0)) {
    errors.push(`${at}.release_cap: must be a positive integer`);
  }

  for (const id of list(config.grandfathered)) {
    const card = cards.get(id);
    if (!card) errors.push(`${at}.grandfathered: unknown card "${show(id)}"`);
    else if (card.qa_exempt !== undefined) errors.push(`${at}.grandfathered: "${id}" is already qa_exempt`);
  }
  checkUnique(list(config.grandfathered), `${at}.grandfathered`, errors);
}

function checkGap(gap, label, errors) {
  if (!isPlainObject(gap)) {
    errors.push(`${label}: must be an object`);
    return;
  }
  checkAllowedKeys(gap, GAP_KEYS, label, errors);
  checkText(gap.owner, MAX_TEXT, `${label}.owner`, errors);
  const expected = gap.expected_failure;
  const at = `${label}.expected_failure`;
  if (!isPlainObject(expected)) {
    errors.push(`${at}: must be an object`);
    return;
  }
  checkAllowedKeys(expected, EXPECTED_FAILURE_KEYS, at, errors);
  if ((expected.error === undefined) === (expected.pattern === undefined)) {
    errors.push(`${at}: must have exactly one of error or pattern`);
  }
  if (expected.error !== undefined) checkText(expected.error, MAX_TEXT, `${at}.error`, errors);
  if (expected.pattern !== undefined) {
    checkText(expected.pattern, MAX_TEXT, `${at}.pattern`, errors);
    if (typeof expected.pattern === 'string') {
      try {
        if (new RegExp(expected.pattern).test('')) errors.push(`${at}.pattern: must not match empty output`);
      } catch (err) {
        errors.push(`${at}.pattern: ${err.message}`);
      }
    }
  }
  if (expected.exit !== undefined && (!Number.isInteger(expected.exit) || expected.exit === 0)) {
    errors.push(`${at}.exit: must be a non-zero integer`);
  }
}

function checkScenario(scenario, label, { cards, lanes, errors }) {
  checkAllowedKeys(scenario, SCENARIO_KEYS, label, errors);
  checkText(scenario.title, MAX_TEXT, `${label}.title`, errors);
  if (!Array.isArray(scenario.cards) || !scenario.cards.length) {
    errors.push(`${label}.cards: must be a non-empty array`);
  } else {
    for (const id of scenario.cards) if (!cards.has(id)) errors.push(`${label}.cards: unknown card "${show(id)}"`);
    checkUnique(scenario.cards, `${label}.cards`, errors);
  }
  if (!QA_ENTRIES.includes(scenario.entry)) errors.push(`${label}.entry: must be one of ${QA_ENTRIES.join(', ')}`);
  if (!QA_TIERS.includes(scenario.tier)) errors.push(`${label}.tier: must be one of ${QA_TIERS.join(', ')}`);
  if (typeof scenario.lane !== 'string' || !Object.hasOwn(lanes, scenario.lane)) {
    errors.push(`${label}.lane: unknown lane "${show(scenario.lane)}"`);
  }
  if (typeof scenario.core !== 'boolean') errors.push(`${label}.core: must be a boolean`);
  if (scenario.requires_engines !== undefined) {
    checkTextList(scenario.requires_engines, `${label}.requires_engines`, errors, { allowEmpty: true });
  }
  if (!isPlainObject(scenario.input)) errors.push(`${label}.input: must be an object`);
  else checkPrivate(scenario.input, `${label}.input`, errors);
  checkText(scenario.expect, MAX_TEXT, `${label}.expect`, errors);
  if (scenario.gap !== undefined) checkGap(scenario.gap, `${label}.gap`, errors);
}

/** Every static contract violation, as messages. An unadopted repository has none. */
export function validateQa(qa, map) {
  if (!qa) return [];
  if (qa.config === undefined) {
    return [`qa/features: ${QA_CONFIG_PATH} is missing, so these feature files are not enforced. Restore it or run \`daedalus qa init\``];
  }
  const errors = [];
  const cards = new Map(cardsOf(map).map((card) => [card.id, card]));
  const config = isPlainObject(qa.config) ? qa.config : {};
  checkConfig(qa.config, { cards, errors });

  const owners = new Map();
  for (const { id, data } of qa.features) {
    const at = `qa/features/${id}.json`;
    if (!FEATURE_ID_RE.test(id)) errors.push(`${at}: filename must match ${FEATURE_ID_RE}`);
    if (!isPlainObject(data)) {
      errors.push(`${at}: must be a JSON object`);
      continue;
    }
    checkAllowedKeys(data, FEATURE_KEYS, at, errors);
    checkText(data.name, MAX_TEXT, `${at}.name`, errors);
    checkTextList(data.reach, `${at}.reach`, errors);
    if (data.gotchas !== undefined) checkTextList(data.gotchas, `${at}.gotchas`, errors, { allowEmpty: true });
    if (!Array.isArray(data.scenarios) || !data.scenarios.length) {
      errors.push(`${at}.scenarios: must be a non-empty array`);
      continue;
    }
    for (const [i, scenario] of data.scenarios.entries()) {
      if (!isPlainObject(scenario)) {
        errors.push(`${at}.scenarios[${i}]: must be an object`);
        continue;
      }
      if (typeof scenario.id !== 'string' || !SCENARIO_ID_RE.test(scenario.id)) {
        errors.push(`${at}.scenarios[${i}].id: must be a kebab-case or dotted ID`);
      } else if (owners.has(scenario.id)) {
        errors.push(`${at}.scenarios[${i}].id: duplicate scenario ID "${scenario.id}" (also in ${owners.get(scenario.id)})`);
      } else {
        owners.set(scenario.id, at);
      }
      checkScenario(scenario, `scenario(${typeof scenario.id === 'string' ? scenario.id : `${id}#${i}`})`, {
        cards, lanes: isPlainObject(config.lanes) ? config.lanes : {}, errors,
      });
    }
  }

  const scenarios = qaScenarios(qa).map((x) => x.scenario);
  const release = scenarios.filter((s) => s.core === true && ['live', 'manual'].includes(s.tier));
  const cap = config.release_cap ?? DEFAULT_RELEASE_CAP;
  if (release.length > cap) {
    errors.push(`qa/config.json.release_cap: ${release.length} core live and manual scenarios exceed the cap of ${cap}`);
  }

  const grandfathered = new Set(list(config.grandfathered));
  for (const card of cards.values()) {
    if (card.status !== 'verified' || card.qa_exempt !== undefined || grandfathered.has(card.id)) continue;
    const linked = scenarios.filter((s) => linksTo(s, card.id));
    if (!linked.some((s) => s.tier === 'offline')) {
      errors.push(`item(${card.id}): verified status requires at least one linked offline QA scenario`);
    }
    for (const s of linked.filter((x) => x.gap !== undefined)) {
      errors.push(`item(${card.id}): verified status is blocked by the open gap in scenario "${s.id}"`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Git snapshots. Any git failure throws: an empty change set must never stand in for an unreadable one.
// ---------------------------------------------------------------------------

export function gitText(root, args) {
  const res = runGit(root, args);
  if (!res.ok) fail(`git ${args[0]} failed: ${res.stderr || 'no output'}${shallowHint(root)}`, 'GIT_FAILED');
  return res.stdout;
}

export function resolveRef(root, ref, label) {
  // A leading dash would be read as an option.
  if (!isText(ref) || ref.startsWith('-')) fail(`Expected a git ref for --${label}`, 'GIT_FAILED');
  const res = runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = res.stdout.trim();
  if (!res.ok || !/^[0-9a-f]{40,64}$/.test(sha)) {
    fail(`Cannot resolve --${label} "${ref}" to a commit${shallowHint(root)}`, 'GIT_FAILED');
  }
  return sha;
}

/** The committed map, decisions and QA contract, read from git objects only. `qa` is null before adoption. */
export function readContractAt(root, sha) {
  const files = new Map();
  for (const line of gitText(root, ['ls-tree', '-r', '-z', sha, '--', `${DESIGN_MAP_DIR}/`]).split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    files.set(line.slice(tab + 1), line.slice(0, tab).split(' ')[2]);
  }
  const read = (path) => {
    if (!files.has(path)) return undefined;
    const text = gitText(root, ['cat-file', 'blob', files.get(path)]);
    try {
      return JSON.parse(text);
    } catch (err) {
      return fail(`Invalid JSON in ${path} at ${sha.slice(0, 12)}: ${err.message}`, 'INVALID_JSON');
    }
  };
  const config = read(QA_CONFIG_PATH);
  const features = [...files.keys()].filter((p) => FEATURE_FILE_RE.test(p)).sort()
    .map((path) => ({ id: path.match(FEATURE_FILE_RE)[1], data: read(path) }));
  return {
    map: read(`${DESIGN_MAP_DIR}/map.json`),
    decisions: list(read(`${DESIGN_MAP_DIR}/decisions.json`)?.entries).filter(isPlainObject),
    qa: config === undefined && !features.length ? null : { config, features },
  };
}

export function assertValidContract(contract, sha) {
  const invalid = validateQa(contract.qa, contract.map);
  if (invalid.length) {
    throw new DesignMapError(`QA contract is invalid at ${sha.slice(0, 12)}:\n${invalid.map((e) => `  - ${e}`).join('\n')}`, {
      code: 'VALIDATION_FAILED', issues: invalid,
    });
  }
}

/** Changed paths relative to `root`. A rename contributes both its old and its new path. */
function changesBetween(root, base, head) {
  const fields = gitText(root, [
    'diff-tree', '-r', '-z', '-M', '--raw', '--relative', '--no-ext-diff', '--ignore-submodules=none', base, head,
  ]).split('\0');
  const paths = new Set();
  const submodules = new Set();
  for (let i = 0; i < fields.length && fields[i] !== '';) {
    // ":<old mode> <new mode> <old id> <new id> <status>", then one path, or two for a rename.
    const [oldMode, newMode, , , status = ''] = fields[i++].split(' ');
    const count = /^[RC]\d*$/.test(status) ? 2 : /^[AMDT]$/.test(status) ? 1 : 0;
    const names = fields.slice(i, i + count);
    if (!count || names.length !== count || names.some((n) => !n)) fail(`Unexpected git diff entry "${status}"`, 'GIT_FAILED');
    for (const name of names) {
      paths.add(name);
      if (oldMode === ':160000' || newMode === '160000') submodules.add(name);
    }
    i += count;
  }
  return { files: [...paths].sort(), submodules };
}

// ---------------------------------------------------------------------------
// Path matching
// ---------------------------------------------------------------------------

const cleanPath = (path) => posix.normalize(normalizeRepoPath(path));

/** A case-insensitive checkout accepts a live path that Git spells differently, so spelling is folded. */
const fold = (path) => path.normalize('NFC').toLowerCase();

/** Prefix match, in both directions so that a submodule bump reaches the live paths inside it. */
function underPath(rawFile, rawPath) {
  const [file, path] = [fold(rawFile), fold(rawPath)];
  return file === path || file.startsWith(`${path}/`) || path.startsWith(`${file}/`);
}

function globToRegExp(glob) {
  const source = glob.replace(/\*\*\/|\*\*|\*|\?|[\\^$.|+()[\]{}]/g, (token) => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    if (token === '?') return '[^/]';
    return `\\${token}`;
  });
  return new RegExp(`^${source}(?:/.*)?$`, 's');
}

function matchesGlobal(file, pattern) {
  const path = cleanPath(pattern);
  return underPath(file, path) || (/[*?]/.test(path) && globToRegExp(fold(path)).test(fold(file)));
}

/** The card's own live paths, or its engine's when it declares none. */
function surfaceOf(map, card) {
  const own = list(card.live_paths).filter(isText);
  const paths = own.length ? own : list(list(map?.engines).find((e) => e?.id === card.engine)?.live_paths).filter(isText);
  return paths.map(cleanPath);
}

// ---------------------------------------------------------------------------
// Contract regressions against the base
// ---------------------------------------------------------------------------

/** True when prose names an ID as a whole token. A single plain word must be quoted in backticks. */
function mentions(text, id) {
  if (typeof text !== 'string') return false;
  if (!/[./-]/.test(id)) return text.includes(`\`${id}\``);
  const escaped = id.replace(/[.\\]/g, '\\$&');
  return new RegExp(`(?<![\\w./-])${escaped}(?![\\w/-]|\\.[\\w])`).test(text);
}

/** Only a complete entry under an unused ID approves anything. Relabeling an old decision does not. */
function newChangedDecisions(base, head) {
  const before = new Set(base.decisions.map((d) => d.id));
  return head.decisions.filter((d) => d.kind === 'changed' && !before.has(d.id) &&
    [d.id, d.date, d.title, d.now, d.was].every(isText));
}

const inProse = (d, id) => [d.title, d.now, d.was].some((text) => mentions(text, id));
const namesCard = (d, id) => list(d.item_ids).includes(id) || inProse(d, id);

function scenarioWeakenings(before, after, baseQa, headQa) {
  if (!after) return [{ rule: 'scenario-removed', what: 'was deleted or renamed' }];
  const out = [];
  const removed = list(before.cards).filter((id) => !linksTo(after, id));
  if (removed.length) out.push({ rule: 'scenario-cards-shrunk', what: `no longer covers ${removed.join(', ')}`, cards: removed });
  if (QA_TIERS.indexOf(after.tier) > QA_TIERS.indexOf(before.tier)) {
    out.push({ rule: 'scenario-tier-downgraded', what: `moved from ${before.tier} to ${after.tier}` });
  }
  if (before.core === true && after.core !== true) out.push({ rule: 'scenario-core-removed', what: 'is no longer core' });
  const engines = list(before.requires_engines).filter((e) => !list(after.requires_engines).includes(e));
  if (engines.length) out.push({ rule: 'scenario-engines-shrunk', what: `no longer requires ${engines.join(', ')}` });
  // A deleted config is its own regression, so it is not repeated for every scenario.
  if (headQa?.config !== undefined && proofOf(baseQa, before.lane) === 'signed' && proofOf(headQa, after.lane) !== 'signed') {
    out.push({ rule: 'scenario-proof-downgraded', what: 'no longer needs a signed receipt' });
  }
  if (before.gap === undefined && after.gap !== undefined) out.push({ rule: 'scenario-gap-opened', what: 'went from PASS to GAP' });
  return out;
}

/** Every scenario that changed between two contracts, in the shape the drift audit records. */
export function qaContractEdits(baseQa, headQa) {
  const index = (qa) => new Map(qaScenarios(qa).map(({ scenario }) => [scenario.id, scenario]));
  const [before, after] = [index(baseQa), index(headQa)];
  const edits = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const [a, b] = [before.get(id), after.get(id)];
    const fields = {};
    for (const key of SCENARIO_KEYS) {
      if (key !== 'id' && !isDeepStrictEqual(a?.[key], b?.[key])) fields[key] = { before: a?.[key] ?? null, after: b?.[key] ?? null };
    }
    const weaker = a ? scenarioWeakenings(a, b, baseQa, headQa) : [];
    if (a && b && !Object.keys(fields).length && !weaker.length) continue;
    // A changed action, proof text or gap can hide a weaker promise that no rule recognizes.
    const reworded = a && (['input', 'expect', 'entry'].some((k) => fields[k]) || (fields.gap && b?.gap !== undefined));
    edits.push({ id: `qa:${id}`, change: !a ? 'added' : !b ? 'removed' : 'edited', may_weaken: Boolean(weaker.length || reworded), fields });
  }
  return edits;
}

function contractRegressions(base, head, touched) {
  const out = [];
  const add = (rule, subject, message) => out.push({ rule, subject, message });
  const baseCards = new Map(cardsOf(base.map).map((c) => [c.id, c]));
  const headCards = cardsOf(head.map);
  const approvals = newChangedDecisions(base, head);

  if (base.qa?.config !== undefined && head.qa?.config === undefined) {
    add('config-deleted', QA_CONFIG_PATH, `${QA_CONFIG_PATH} was deleted. An adopted QA contract cannot be dropped`);
  }

  const before = new Set(list(base.qa?.config?.grandfathered));
  const grandfathered = new Set(list(head.qa?.config?.grandfathered));
  if (base.qa?.config !== undefined) {
    for (const id of grandfathered) {
      if (!before.has(id)) add('grandfathered-grew', id, `grandfathered gained "${id}". The list can only shrink`);
    }
  }
  for (const card of headCards) {
    const old = baseCards.get(card.id);
    if (base.map && grandfathered.has(card.id) && card.status === 'verified' && old?.status !== 'verified') {
      add('grandfathered-promoted', card.id, `"${card.id}" was promoted to verified while grandfathered. Remove it from the list and link an offline scenario`);
    }
    if (card.qa_exempt !== undefined && card.qa_exempt !== old?.qa_exempt && !approvals.some((d) => namesCard(d, card.id))) {
      add('exempt-unapproved', card.id, `"${card.id}" gained qa_exempt without a new "changed" decision naming the card`);
    }
  }

  const scenarios = qaScenarios(head.qa).map((x) => x.scenario);
  for (const card of headCards) {
    if (!touched.has(card.id) || card.qa_exempt !== undefined || grandfathered.has(card.id)) continue;
    if (!scenarios.some((s) => s.tier === 'offline' && linksTo(s, card.id))) {
      add('touched-card-unlinked', card.id, `"${card.id}" had its live paths changed but links no offline scenario`);
    }
  }

  // Deleting the card must not be a way around the rule above. Removing it for real takes a decision.
  const headIds = new Set(headCards.map((c) => c.id));
  for (const card of baseCards.values()) {
    if (headIds.has(card.id) || !touched.has(card.id) || card.qa_exempt !== undefined || before.has(card.id)) continue;
    // A card that had offline scenarios is already guarded by the scenario rules below.
    if (qaScenarios(base.qa).some(({ scenario: s }) => s.tier === 'offline' && linksTo(s, card.id))) continue;
    if (!approvals.some((d) => namesCard(d, card.id))) {
      add('touched-card-deleted', card.id, `"${card.id}" was deleted together with a change to its live paths, without a new "changed" decision naming it`);
    }
  }

  const after = new Map(scenarios.map((s) => [s.id, s]));
  for (const { scenario } of qaScenarios(base.qa)) {
    for (const { rule, what, cards } of scenarioWeakenings(scenario, after.get(scenario.id), base.qa, head.qa)) {
      const affected = cards ?? list(scenario.cards);
      const approved = approvals.some((d) => inProse(d, scenario.id)) ||
        (affected.length > 0 && affected.every((id) => approvals.some((d) => namesCard(d, id))));
      if (!approved) add(rule, scenario.id, `scenario "${scenario.id}" ${what} without a new "changed" decision naming it or its cards`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Due selection
// ---------------------------------------------------------------------------

/** Scenario IDs from a prior run: a JSON array, or an object with a `failures` array, of IDs or `{ id }`. */
export function parsePrior(data) {
  const entries = Array.isArray(data) ? data : data?.failures;
  const ids = Array.isArray(entries) ? entries.map((x) => (typeof x === 'string' ? x : x?.id)) : null;
  if (!ids || !ids.every(isText)) {
    fail('--prior: expected a JSON array of scenario IDs, or an object with a "failures" array', 'INVALID_PRIOR');
  }
  return [...new Set(ids)];
}

/**
 * Select the scenarios that a change makes due, and list contract regressions. Only the offline tier is selected unless
 * `tiers` says otherwise, so a routine run can never reach a paid one.
 * The comparison starts at the merge base, so unrelated progress on the base branch is not read as a deletion.
 */
export function computeDue(root, { base: baseRef, head: headRef = 'HEAD', prior = [], tiers = ['offline'] } = {}) {
  if (probeGitRepo(root) !== 'repo') fail('qa due needs a git repository and the git executable', 'GIT_FAILED');
  const baseSha = resolveRef(root, baseRef, 'base');
  const headSha = resolveRef(root, headRef, 'head');
  const mergeBase = gitText(root, ['merge-base', baseSha, headSha]).trim();

  const { files, submodules } = changesBetween(root, mergeBase, headSha);
  const base = readContractAt(root, mergeBase);
  const head = readContractAt(root, headSha);
  if (!head.map) fail(`No ${DESIGN_MAP_DIR}/map.json at ${headSha.slice(0, 12)}`, 'MISSING_FILE');
  const adopted = head.qa?.config !== undefined;
  if (!adopted && base.qa?.config === undefined) {
    fail(`No ${QA_CONFIG_PATH} at ${headSha.slice(0, 12)}. Run \`daedalus qa init\` and commit the result`, 'QA_NOT_ADOPTED');
  }
  // With the config deleted there is nothing to validate, and the deletion itself is reported below.
  if (adopted) assertValidContract(head, headSha);

  const sides = [base, head];
  const all = qaScenarios(head.qa);
  const offline = all.filter((x) => x.scenario.tier === 'offline');
  const headCards = new Map(cardsOf(head.map).map((c) => [c.id, c]));
  const baseCards = new Map(cardsOf(base.map).map((c) => [c.id, c]));
  const surfaces = sides.flatMap(({ map }) => cardsOf(map).map((card) => ({ id: card.id, paths: surfaceOf(map, card) })));
  const engineSurface = sides.flatMap(({ map }) => list(map?.engines).flatMap((e) => list(e?.live_paths).filter(isText).map(cleanPath)));
  const globalPaths = [...new Set(sides.flatMap(({ qa }) => list(qa?.config?.global_paths).filter(isText)))];
  const hasOffline = (id) => offline.some((x) => linksTo(x.scenario, id));

  const fullReasons = [];
  const unmapped = [];
  const touched = new Set();
  for (const file of files) {
    // Paths inside a submodule are not visible here, so any pattern could match one.
    if (submodules.has(file)) fullReasons.push(`submodule ${file} changed`);
    if (file === QA_CONFIG_PATH) fullReasons.push(`${file} changed`);
    const pattern = globalPaths.find((p) => matchesGlobal(file, p));
    if (pattern) fullReasons.push(`${file} matches global path ${pattern}`);

    const matched = [...new Set(surfaces.filter((s) => s.paths.some((p) => underPath(file, p))).map((s) => s.id))];
    for (const id of matched) touched.add(id);
    if (!matched.length && !engineSurface.some((p) => underPath(file, p))) {
      unmapped.push(file);
      continue;
    }
    // An exempt card needs no scenario of its own, but it cannot vouch for a file either.
    const uncovered = matched.filter((id) => !hasOffline(id) && headCards.get(id)?.qa_exempt === undefined);
    if (uncovered.length) fullReasons.push(`${file} belongs to ${uncovered.join(', ')} without an offline scenario`);
    else if (!matched.some(hasOffline)) fullReasons.push(`${file} has no card with an offline scenario`);
  }

  const redefined = new Set([...headCards.keys()].filter((id) => {
    const old = baseCards.get(id);
    return !isDeepStrictEqual(old, headCards.get(id)) ||
      !isDeepStrictEqual(surfaceOf(base.map, old), surfaceOf(head.map, headCards.get(id)));
  }));
  const fileSet = new Set(files);
  const priorSet = new Set(prior);
  const due = [];
  for (const { feature, scenario } of all.filter((x) => tiers.includes(x.scenario.tier))) {
    const reasons = [];
    if (scenario.core) reasons.push('core');
    for (const id of list(scenario.cards)) {
      if (touched.has(id)) reasons.push(`touched:${id}`);
      if (redefined.has(id)) reasons.push(`card-changed:${id}`);
    }
    if (fileSet.has(`${QA_FEATURES_DIR}/${feature}.json`)) reasons.push('feature-changed');
    if (priorSet.has(scenario.id)) reasons.push('prior-failure');
    if (fullReasons.length) reasons.push('full');
    if (!reasons.length) continue;
    due.push({
      id: scenario.id, feature, title: scenario.title, cards: scenario.cards, entry: scenario.entry, lane: scenario.lane,
      core: scenario.core,
      ...(scenario.requires_engines?.length && { requires_engines: scenario.requires_engines }),
      ...(scenario.gap && { gap: scenario.gap }),
      reasons,
    });
  }

  const known = new Map(all.map((x) => [x.scenario.id, x.scenario.tier]));
  const warnings = prior.filter((id) => known.get(id) !== 'offline').map((id) =>
    `prior failure "${id}" is ${known.has(id) ? `a ${known.get(id)} scenario, which due does not select` : 'not a scenario at the head commit'}`);

  const regressions = contractRegressions(base, head, touched);
  return {
    ok: regressions.length === 0,
    base: baseSha,
    head: headSha,
    merge_base: mergeBase,
    full: fullReasons.length > 0,
    full_reasons: fullReasons,
    changed_files: files,
    unmapped_files: unmapped,
    touched_cards: [...touched].sort(),
    due,
    regressions,
    warnings,
  };
}

export function formatDue(res) {
  const lines = [
    `QA due ${res.merge_base.slice(0, 12)}..${res.head.slice(0, 12)}: ${res.due.length} offline scenarios${res.full ? ' (full suite)' : ''}, ${res.changed_files.length} changed files`,
    ...res.full_reasons.map((r) => `  full: ${r}`),
    ...res.due.map((s) => `  - ${s.id} [${s.lane}]${s.gap ? ' GAP' : ''} (${s.reasons.join(', ')})`),
  ];
  if (res.unmapped_files.length) lines.push(`  outside every live path: ${res.unmapped_files.join(', ')}`);
  if (res.regressions.length) {
    lines.push(`Contract regressions (${res.regressions.length}):`, ...res.regressions.map((r) => `  - [${r.rule}] ${r.message}`));
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Generated views. Both show what is declared, never a result.
// ---------------------------------------------------------------------------

/** Viewer summary of the declared contract. Undefined when the repository has not opted in. */
export function summarizeQa(qa) {
  if (!isPlainObject(qa?.config)) return undefined;
  return {
    scenarios: qaScenarios(qa).map(({ feature, scenario: s }) => ({
      id: s.id, title: s.title, feature, cards: list(s.cards), entry: s.entry, tier: s.tier, lane: s.lane, core: s.core === true,
      ...(isPlainObject(s.gap) && { gap: s.gap }),
    })),
    grandfathered: list(qa.config.grandfathered),
  };
}

export function renderQaMatrix(qa, map) {
  const cell = (value) => escapeMdCell(value).replace(/</g, '&lt;') || '—';
  const codes = (values) => list(values).map((v) => `\`${v}\``).join(', ') || '—';
  const gapCell = (gap) => {
    if (!gap) return '—';
    const { error, pattern, exit } = gap.expected_failure;
    const expected = error !== undefined ? `error "${error}"` : `pattern /${pattern}/`;
    return cell(`${gap.owner}: ${expected}${exit === undefined ? '' : `, exit ${exit}`}`);
  };
  const features = [...qa.features].sort((a, b) => (a.id < b.id ? -1 : 1));
  const scenarios = qaScenarios(qa).map((x) => x.scenario);
  const lines = [
    '<!-- Generated by daedalus qa matrix. Do not edit manually. -->',
    '# QA Feature Matrix',
    '',
    'Declared scenarios only. This file does not record any run result.',
    '',
    `- **Totals:** ${features.length} features · ${scenarios.length} scenarios · ${scenarios.filter((s) => s.gap).length} open gaps`,
  ];
  for (const { id, data } of features) {
    lines.push('', `## ${cell(data.name)} (\`${id}\`)`, '', `- **Entry points:** ${data.reach.map(cell).join(' · ')}`);
    if (data.gotchas?.length) lines.push(`- **Gotchas:** ${data.gotchas.map(cell).join(' · ')}`);
    lines.push(
      '',
      '| Scenario | Title | Cards | Entry | Tier / Lane | Core | Engines | Gap |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      ...data.scenarios.map((s) =>
        `| \`${s.id}\` | ${cell(s.title)} | ${codes(s.cards)} | ${s.entry} | ${s.tier} / ${s.lane} | ${s.core ? 'yes' : 'no'} | ${cell(list(s.requires_engines).join(', '))} | ${gapCell(s.gap)} |`),
    );
  }
  const exempt = cardsOf(map).filter((c) => c.qa_exempt !== undefined).sort((a, b) => (a.id < b.id ? -1 : 1));
  lines.push(
    '',
    '## Cards Without Required Scenarios',
    '',
    `- **Grandfathered:** ${codes([...list(qa.config.grandfathered)].sort())}`,
    `- **Exempt:** ${exempt.map((c) => `\`${c.id}\` (${c.qa_exempt})`).join(', ') || '—'}`,
    '',
  );
  return lines.join('\n');
}
