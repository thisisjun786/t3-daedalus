import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import {
  ALLOWED_DECISIONS_KEYS,
  ALLOWED_DECISION_ENTRY_KEYS,
  ALLOWED_DECISION_LINE_KEYS,
  ALLOWED_ENGINE_KEYS,
  ALLOWED_EVIDENCE_KEYS,
  ALLOWED_ITEM_KEYS,
  ALLOWED_MAP_KEYS,
  ALLOWED_MILESTONE_KEYS,
  ALLOWED_POLICY_KEYS,
  ALLOWED_PROJECT_KEYS,
  ALLOWED_PROOF_KEYS,
  ARRAY_LIMITS,
  DECISIONS_VERSION,
  DECISION_KINDS,
  DEFAULT_POLICY,
  DIALOGUES,
  DesignMapError,
  ENGINE_GROUPS,
  KINDS,
  MAP_VERSION,
  POLICY_CEILING,
  PRIVATE_RE,
  QA_EXEMPTIONS,
  STATUSES,
  TIERS,
  WORKSPACES,
  loadDesignMap,
  normalizeRepoPath,
  parseCargoWorkspaceMembers,
} from './schema.mjs';
import { renderDesignMapDoc } from './build.mjs';
import { loadQa, qaScenarios, validateQa } from './qa.mjs';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const COMMIT_RE = /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/;
const SLUG_RE = /^[a-z][a-z0-9-]*$/;
const ITEM_ID_RE = /^[a-z0-9-]+\/[a-z0-9-]+$/;
const ENTRY_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const MILESTONE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/;
const VERSION_RE = /^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const ADR_RE = /^\d{4}$/;
const URL_RE = /^https?:\/\/\S+$/i;

// A git hook exports these for its own repository. They would redirect every lookup away from `root`.
const GIT_LOCATION_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
];

export function runGit(root, args, { input, env: extraEnv } = {}) {
  const env = { ...process.env, LC_ALL: 'C', ...extraEnv };
  for (const key of GIT_LOCATION_ENV) delete env[key];
  const res = spawnSync('git', ['-C', root, ...args], {
    env,
    input: input ?? '',
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    missingGit: res.error?.code === 'ENOENT',
    stdout: res.stdout ?? '',
    stderr: (res.stderr || res.error?.message || '').trim(),
  };
}

/** Nearest directory at or above `start` holding a `.git` entry, or null. */
export function findGitRoot(start) {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(resolve(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/** 'repo' | 'none' | 'no-git' (executable absent). An unusable repository throws instead of passing as 'none'. */
export function probeGitRepo(root) {
  const res = runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (res.ok && res.stdout.trim() === 'true') return 'repo';
  if (!findGitRoot(root)) return 'none';
  if (res.missingGit) return 'no-git';
  throw new DesignMapError(`Cannot read the git repository at the target root: ${res.stderr}`, {
    code: 'GIT_FAILED',
  });
}

/** Map each SHA to its full commit ID, or null when history has no such commit. */
export function resolveCommits(root, shas) {
  const unique = [...new Set(shas)];
  const found = new Map(unique.map((sha) => [sha, null]));
  if (!unique.length) return found;
  const res = runGit(root, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    input: unique.map((sha) => `${sha}^{commit}\n`).join(''),
  });
  const lines = res.stdout.split('\n').filter(Boolean);
  if (!res.ok || lines.length !== unique.length) {
    throw new DesignMapError(`git cat-file failed: ${res.stderr}`, { code: 'GIT_FAILED' });
  }
  for (const [i, sha] of unique.entries()) {
    const [oid, type] = lines[i].split(' ');
    // The prefix test rejects a branch or tag whose name merely looks like a SHA.
    if (type === 'commit' && oid.startsWith(sha)) found.set(sha, oid);
  }
  return found;
}

export function shallowHint(root) {
  return runGit(root, ['rev-parse', '--is-shallow-repository']).stdout.trim() === 'true'
    ? ' (shallow clone: fetch full history, e.g. fetch-depth: 0)'
    : '';
}

function checkProofCommits(root, proofs, errors) {
  if (!proofs.length) return 0;
  try {
    // The hub image ships without git. Only an absent executable or a non-repository skips the gate.
    if (probeGitRepo(root) !== 'repo') return 0;
    const commits = resolveCommits(root, proofs.map((p) => p.commit));
    const missing = proofs.filter((p) => !commits.get(p.commit));
    const hint = missing.length ? shallowHint(root) : '';
    for (const { label, commit } of missing) {
      errors.push(`${label}.proof.commit: "${commit}" is not a commit in this repository${hint}`);
    }
    return proofs.length;
  } catch (err) {
    errors.push(`proof commits: ${err.message}`);
    return 0;
  }
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function checkAllowedKeys(obj, allowed, label, errors) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${label}: unknown key "${key}"`);
    }
  }
}

export function checkText(value, max, label, errors, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    errors.push(`${label}: must be a string`);
    return;
  }
  if (!allowEmpty && value.trim().length === 0) {
    errors.push(`${label}: must not be empty`);
    return;
  }
  if (PRIVATE_RE.test(value)) {
    errors.push(`${label}: contains forbidden private path, domain, or email`);
  }
  if (value.length > max) {
    errors.push(`${label}: exceeds max length (${value.length}/${max} chars)`);
  }
}

function checkRelativePath(rawPath, repoRoot, label, errors, { mustExist = false } = {}) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    errors.push(`${label}: path must be a non-empty string`);
    return null;
  }
  if (PRIVATE_RE.test(rawPath)) {
    errors.push(`${label}: contains forbidden private info`);
    return null;
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    errors.push(`${label}: path must be relative to repository root (${rawPath})`);
    return null;
  }
  const normalized = normalizeRepoPath(rawPath);
  const abs = resolve(repoRoot, normalized);
  const rel = relative(repoRoot, abs);
  if (rel.startsWith('..') || rel === '') {
    errors.push(`${label}: path escapes repository root (${rawPath})`);
    return null;
  }
  if (mustExist && !existsSync(abs)) {
    errors.push(`${label}: live path does not exist in repo (${normalized})`);
  }
  return normalized;
}

function isMemberCovered(member, normalizedLivePaths) {
  return normalizedLivePaths.some(
    (lp) => lp === member || member.startsWith(`${lp}/`) || lp.startsWith(`${member}/`),
  );
}

function checkMilestones(milestones, errors) {
  if (milestones === undefined) return null;
  const ids = new Set();
  if (!Array.isArray(milestones)) {
    errors.push('map.json.milestones: must be an array');
    return ids;
  }
  for (const [index, entry] of milestones.entries()) {
    const path = `map.json.milestones[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(path + ': must be an object');
      continue;
    }
    checkAllowedKeys(entry, ALLOWED_MILESTONE_KEYS, path, errors);
    checkText(entry.id, 80, path + '.id', errors);
    if (typeof entry.id === 'string') {
      if (!MILESTONE_ID_RE.test(entry.id)) errors.push(path + '.id: invalid milestone ID');
      if (ids.has(entry.id)) errors.push(path + '.id: duplicate milestone ID "' + entry.id + '"');
      ids.add(entry.id);
    }
    checkText(entry.label, 80, path + '.label', errors);
    if (entry.version !== undefined) checkText(entry.version, 80, path + '.version', errors);
    if (entry.note !== undefined) checkText(entry.note, 400, path + '.note', errors);
    if (entry.github_milestone !== undefined) {
      checkText(entry.github_milestone, 256, `${path}.github_milestone`, errors);
      if (typeof entry.github_milestone === 'string' && /[\r\n]/.test(entry.github_milestone)) {
        errors.push(`${path}.github_milestone: expected a single title`);
      }
    }
  }
  return ids;
}

export function checkDesignMap(repoDir = process.cwd(), options) {
  return checkLoadedDesignMap(loadDesignMap(repoDir), options);
}

export function checkLoadedDesignMap(
  loaded,
  { checkDoc = false, docPath = 'docs/DESIGN-MAP.md', verifyGitCommits = true } = {},
) {
  const { root, map, decisions, evidence } = loaded;
  // A draft passes null: its cards may be renamed ahead of the committed scenarios.
  const qa = loaded.qa === undefined ? loadQa(root) : loaded.qa;
  const errors = [];
  const proofs = [];

  if (!isPlainObject(map)) {
    throw new DesignMapError('.design-map/map.json must be a JSON object', {
      code: 'VALIDATION_FAILED',
      issues: ['.design-map/map.json must be a JSON object'],
    });
  }

  checkAllowedKeys(map, ALLOWED_MAP_KEYS, 'map.json', errors);
  if (map.version !== MAP_VERSION) {
    errors.push(`map.json.version: must be ${MAP_VERSION}`);
  }

  // Validate project
  let workspace = 'none';
  if (!isPlainObject(map.project)) {
    errors.push('map.json.project: must be an object');
  } else {
    checkAllowedKeys(map.project, ALLOWED_PROJECT_KEYS, 'map.json.project', errors);
    if (typeof map.project.id !== 'string' || !SLUG_RE.test(map.project.id)) {
      errors.push('map.json.project.id: must match /^[a-z][a-z0-9-]*$/');
    }
    checkText(map.project.name, 60, 'map.json.project.name', errors);
    checkText(map.project.repo, 120, 'map.json.project.repo', errors);
    if (map.project.issue_language !== undefined && !['en', 'ko'].includes(map.project.issue_language)) {
      errors.push('map.json.project.issue_language: must be "en" or "ko"');
    }
    if (map.project.workspace !== undefined) {
      if (!WORKSPACES.includes(map.project.workspace)) {
        errors.push(`map.json.project.workspace: must be one of ${WORKSPACES.join(', ')}`);
      } else {
        workspace = map.project.workspace;
      }
    }
  }

  // Validate policy
  const policy = { ...DEFAULT_POLICY };
  if (!isPlainObject(map.policy)) {
    errors.push('map.json.policy: must be an object');
  } else {
    checkAllowedKeys(map.policy, ALLOWED_POLICY_KEYS, 'map.json.policy', errors);
    for (const [key, ceiling] of Object.entries(POLICY_CEILING)) {
      const val = map.policy[key];
      if (!Number.isInteger(val) || val < 20 || val > ceiling) {
        errors.push(`map.json.policy.${key}: must be an integer between 20 and ${ceiling}`);
      } else {
        policy[key] = val;
      }
    }
    if (map.policy.adr_mode !== 'constitutional-only') {
      errors.push('map.json.policy.adr_mode: must be "constitutional-only"');
    }
    if (map.policy.long_spec_docs !== 'forbidden') {
      errors.push('map.json.policy.long_spec_docs: must be "forbidden"');
    }
    if (map.policy.require_proof_for_verified !== true) {
      errors.push('map.json.policy.require_proof_for_verified: must be true');
    }
    if (map.policy.require_milestone !== undefined && map.policy.require_milestone !== true) {
      errors.push('map.json.policy.require_milestone: must be true when set');
    }
    if (map.policy.require_milestone === true && map.milestones === undefined) {
      errors.push('map.json.milestones: required by policy.require_milestone');
    }
  }

  // Validate engines
  const engineMap = new Map();
  const allEngineLivePaths = [];
  if (!Array.isArray(map.engines) || map.engines.length === 0) {
    errors.push('map.json.engines: must be a non-empty array');
  } else {
    for (const eng of map.engines) {
      if (!isPlainObject(eng)) {
        errors.push('map.json.engines[]: entry must be an object');
        continue;
      }
      const label = `engine(${eng.id ?? 'unknown'})`;
      checkAllowedKeys(eng, ALLOWED_ENGINE_KEYS, label, errors);
      if (typeof eng.id !== 'string' || !SLUG_RE.test(eng.id)) {
        errors.push(`${label}.id: must match /^[a-z][a-z0-9-]*$/`);
      } else if (engineMap.has(eng.id)) {
        errors.push(`${label}.id: duplicate engine id "${eng.id}"`);
      } else {
        engineMap.set(eng.id, eng);
      }
      if (!ENGINE_GROUPS.includes(eng.group)) {
        errors.push(`${label}.group: must be "module" or "pillar"`);
      }
      checkText(eng.name, 40, `${label}.name`, errors);
      checkText(eng.alias, 40, `${label}.alias`, errors, { allowEmpty: true });
      checkText(eng.role, 120, `${label}.role`, errors);

      if (!Array.isArray(eng.live_paths)) {
        errors.push(`${label}.live_paths: must be an array`);
      } else {
        if (eng.group === 'module' && eng.live_paths.length === 0) {
          errors.push(`${label}.live_paths: module engines must declare at least one live path`);
        }
        for (const p of eng.live_paths) {
          const normalized = checkRelativePath(p, root, `${label}.live_paths`, errors, {
            mustExist: true,
          });
          if (normalized) allEngineLivePaths.push(normalized);
        }
      }

      if (!Array.isArray(eng.ignore_paths)) {
        errors.push(`${label}.ignore_paths: must be an array`);
      } else {
        for (const p of eng.ignore_paths) {
          checkText(p, 160, `${label}.ignore_paths`, errors);
        }
      }
    }
  }

  // Validate evidence files before checking item references
  for (const [eid, ev] of evidence.entries()) {
    const label = `evidence(${eid})`;
    if (!ENTRY_ID_RE.test(eid)) {
      errors.push(`${label}: filename id must match /^[a-z0-9][a-z0-9_-]*$/`);
    }
    if (!isPlainObject(ev)) {
      errors.push(`${label}: must be a JSON object`);
      continue;
    }
    checkAllowedKeys(ev, ALLOWED_EVIDENCE_KEYS, label, errors);
    checkText(ev.ref, 80, `${label}.ref`, errors);
    checkText(ev.kind, 40, `${label}.kind`, errors);
    if (typeof ev.date !== 'string' || !DATE_RE.test(ev.date)) {
      errors.push(`${label}.date: must be YYYY-MM-DD`);
    }
    checkText(ev.finding, 400, `${label}.finding`, errors);
    if (ev.takeaway !== undefined) checkText(ev.takeaway, 110, `${label}.takeaway`, errors);
    if (ev.avoid !== undefined) checkText(ev.avoid, 110, `${label}.avoid`, errors);
    if (ev.question !== undefined) checkText(ev.question, 240, `${label}.question`, errors);
    if (ev.limit !== undefined) checkText(ev.limit, 240, `${label}.limit`, errors);
    if (ev.url !== undefined) {
      checkText(ev.url, 300, `${label}.url`, errors);
      if (typeof ev.url === 'string' && !URL_RE.test(ev.url)) {
        errors.push(`${label}.url: must be a valid http(s) URL`);
      }
    }
  }

  // Validate items
  const milestoneIds = checkMilestones(map.milestones, errors);
  const itemIds = new Set();
  if (!Array.isArray(map.items)) {
    errors.push('map.json.items: must be an array');
  } else {
    for (const item of map.items) {
      if (!isPlainObject(item)) {
        errors.push('map.json.items[]: entry must be an object');
        continue;
      }
      const label = `item(${item.id ?? 'unknown'})`;
      checkAllowedKeys(item, ALLOWED_ITEM_KEYS, label, errors);

      if (typeof item.id !== 'string' || !ITEM_ID_RE.test(item.id)) {
        errors.push(`${label}.id: must match /^[a-z0-9-]+\\/[a-z0-9-]+$/`);
      } else if (itemIds.has(item.id)) {
        errors.push(`${label}.id: duplicate item id "${item.id}"`);
      } else {
        itemIds.add(item.id);
      }

      if (!KINDS.includes(item.kind)) {
        errors.push(`${label}.kind: must be one of ${KINDS.join(', ')}`);
      }
      if (!TIERS.includes(item.tier)) {
        errors.push(`${label}.tier: must be one of ${TIERS.join(', ')}`);
      }
      if (!STATUSES.includes(item.status)) {
        errors.push(`${label}.status: must be one of ${STATUSES.join(', ')}`);
      }
      if (item.dialogue !== undefined && !DIALOGUES.includes(item.dialogue)) {
        errors.push(`${label}.dialogue: must be one of ${DIALOGUES.join(', ')}`);
      }

      if (item.qa_exempt !== undefined) {
        if (!QA_EXEMPTIONS.includes(item.qa_exempt)) {
          errors.push(`${label}.qa_exempt: must be one of ${QA_EXEMPTIONS.join(', ')}`);
        } else if (item.qa_exempt === 'process-only' && item.kind !== 'pillar') {
          errors.push(`${label}.qa_exempt: "process-only" is valid only on pillar items`);
        }
      }

      const eng = engineMap.get(item.engine);
      if (!eng) {
        errors.push(`${label}.engine: unknown engine "${item.engine}"`);
      } else if (
        (item.kind === 'pillar' && eng.group !== 'pillar') ||
        (item.kind === 'mechanism' && eng.group !== 'module')
      ) {
        errors.push(`${label}: kind "${item.kind}" does not match engine group "${eng.group}"`);
      }

      checkText(item.title, 60, `${label}.title`, errors);
      if (item.en_title !== undefined) {
        checkText(item.en_title, 256, label + '.en_title', errors);
        if (typeof item.en_title === 'string' && /[\r\n\p{Script=Hangul}]/u.test(item.en_title)) {
          errors.push(label + '.en_title: expected a single English title');
        }
      }
      if (milestoneIds && item.milestone === undefined) {
        errors.push(label + '.milestone: required when map.json.milestones is declared');
      } else if (item.milestone !== undefined) {
        const field = label + '.milestone';
        checkText(item.milestone, 80, field, errors);
        if (milestoneIds && !milestoneIds.has(item.milestone)) {
          errors.push(`${field}: unknown milestone ID`);
        } else if (!milestoneIds && typeof item.milestone === 'string') {
          const match = item.milestone.match(VERSION_RE);
          if (!match || match[1]?.split('.').some(part => /^0\d+$/.test(part))) {
            errors.push(field + ': expected a version such as 0.0.1 or a declared milestone ID');
          }
        }
      }
      checkText(item.scene, policy.max_scene_chars, `${label}.scene`, errors);

      if (item.status !== 'verified') {
        checkText(item.current_gap, policy.max_gap_chars, `${label}.current_gap`, errors);
      } else if (item.current_gap !== undefined) {
        checkText(item.current_gap, policy.max_gap_chars, `${label}.current_gap`, errors);
      }

      const [mkMin, mkMax] = ARRAY_LIMITS.mustKeep;
      if (!Array.isArray(item.must_keep) || item.must_keep.length < mkMin || item.must_keep.length > mkMax) {
        errors.push(`${label}.must_keep: must have ${mkMin}..${mkMax} entries`);
      } else {
        for (const x of item.must_keep) checkText(x, policy.max_bullet_chars, `${label}.must_keep`, errors);
      }

      const [neMin, neMax] = ARRAY_LIMITS.notEnough;
      if (!Array.isArray(item.not_enough) || item.not_enough.length < neMin || item.not_enough.length > neMax) {
        errors.push(`${label}.not_enough: must have ${neMin}..${neMax} entries`);
      } else {
        for (const x of item.not_enough) checkText(x, policy.max_bullet_chars, `${label}.not_enough`, errors);
      }

      const [dwMin, dwMax] = ARRAY_LIMITS.doneWhen;
      if (!Array.isArray(item.done_when) || item.done_when.length < dwMin || item.done_when.length > dwMax) {
        errors.push(`${label}.done_when: must have ${dwMin}..${dwMax} entries`);
      } else {
        let hasMechanismTest = false;
        for (const x of item.done_when) {
          checkText(x, policy.max_bullet_chars, `${label}.done_when`, errors);
          if (typeof x === 'string') {
            const isTest = x.endsWith('(test)');
            const isFile = x.endsWith('(file)');
            if (isTest) hasMechanismTest = true;
            if (item.kind === 'mechanism' && !isTest && !isFile) {
              errors.push(`${label}.done_when: mechanism checks must end with "(test)" or "(file)": ${x}`);
            } else if (item.kind === 'pillar' && !isTest && !x.endsWith('(check)') && !isFile) {
              errors.push(`${label}.done_when: pillar checks must end with "(test)", "(check)", or "(file)": ${x}`);
            }
          }
        }
        if (item.kind === 'mechanism' && !hasMechanismTest) {
          errors.push(`${label}.done_when: mechanism must include at least one "(test)" check`);
        }
      }

      checkText(item.target_repo, 120, `${label}.target_repo`, errors);

      if (!Array.isArray(item.live_paths) || item.live_paths.length === 0) {
        errors.push(`${label}.live_paths: must declare at least one live path`);
      } else {
        for (const p of item.live_paths) {
          checkRelativePath(p, root, `${label}.live_paths`, errors, { mustExist: true });
        }
      }

      if (!Array.isArray(item.ignore_paths)) {
        errors.push(`${label}.ignore_paths: must be an array`);
      } else {
        for (const p of item.ignore_paths) checkText(p, 160, `${label}.ignore_paths`, errors);
      }

      if (!Array.isArray(item.refs)) {
        errors.push(`${label}.refs: must be an array`);
      } else {
        for (const r of item.refs) checkText(r, 80, `${label}.refs`, errors);
      }

      if (!Array.isArray(item.adrs) || !item.adrs.every((n) => typeof n === 'string' && ADR_RE.test(n))) {
        errors.push(`${label}.adrs: must be an array of 4-digit ADR numbers`);
      }

      if (!Array.isArray(item.evidence)) {
        errors.push(`${label}.evidence: must be an array`);
      } else {
        for (const eid of item.evidence) {
          if (typeof eid !== 'string' || !evidence.has(eid)) {
            errors.push(`${label}.evidence: missing evidence file .design-map/evidence/${eid}.json`);
          }
        }
      }

      if (!Array.isArray(item.issues) || !item.issues.every((n) => Number.isInteger(n) && n > 0)) {
        errors.push(`${label}.issues: must be an array of positive integers`);
      }

      if (item.decision_lines !== undefined) {
        if (!Array.isArray(item.decision_lines)) {
          errors.push(`${label}.decision_lines: must be an array`);
        } else {
          for (const dl of item.decision_lines) {
            if (!isPlainObject(dl)) {
              errors.push(`${label}.decision_lines[]: must be an object`);
              continue;
            }
            checkAllowedKeys(dl, ALLOWED_DECISION_LINE_KEYS, `${label}.decision_lines`, errors);
            checkText(dl.name, 60, `${label}.decision_lines.name`, errors);
            checkText(dl.line, policy.max_gap_chars, `${label}.decision_lines.line`, errors);
          }
        }
      }

      // Grounding rules
      if (item.kind === 'mechanism' && Array.isArray(item.refs) && item.refs.length > 0) {
        if (!Array.isArray(item.evidence) || item.evidence.length === 0) {
          errors.push(`${label}: mechanism with external refs requires at least 1 evidence file`);
        }
      }
      if (item.kind === 'pillar') {
        const hasAdr = Array.isArray(item.adrs) && item.adrs.length > 0;
        const hasEv = Array.isArray(item.evidence) && item.evidence.length > 0;
        if (!hasAdr && !hasEv) {
          errors.push(`${label}: pillar requires at least 1 ADR or 1 evidence file`);
        }
      }

      // Verified proof gate
      if (item.status === 'verified') {
        if (!isPlainObject(item.proof)) {
          errors.push(`${label}: verified status requires proof { commit, checked_at, evidence }`);
        } else {
          checkAllowedKeys(item.proof, ALLOWED_PROOF_KEYS, `${label}.proof`, errors);
          if (typeof item.proof.commit !== 'string' || !COMMIT_RE.test(item.proof.commit)) {
            errors.push(`${label}.proof.commit: must be a 7..40 char hex commit SHA`);
          } else {
            proofs.push({ label, commit: item.proof.commit });
          }
          if (typeof item.proof.checked_at !== 'string' || !DATE_RE.test(item.proof.checked_at)) {
            errors.push(`${label}.proof.checked_at: must be YYYY-MM-DD`);
          }
          checkText(item.proof.evidence, 200, `${label}.proof.evidence`, errors);
        }
      } else if (item.proof !== undefined) {
        checkAllowedKeys(item.proof, ALLOWED_PROOF_KEYS, `${label}.proof`, errors);
      }
    }
  }

  // A rename names an ID that is gone, so it needs the complete list of active IDs.
  const renamedFrom = new Set();
  for (const item of Array.isArray(map.items) ? map.items : []) {
    const old = item?.renamed_from;
    if (old === undefined) continue;
    const label = `item(${item.id ?? 'unknown'}).renamed_from`;
    if (typeof old !== 'string' || !ITEM_ID_RE.test(old)) errors.push(`${label}: must match /^[a-z0-9-]+\\/[a-z0-9-]+$/`);
    else if (old === item.id) errors.push(`${label}: must differ from the item id`);
    else if (itemIds.has(old)) errors.push(`${label}: "${old}" is still an active item`);
    else if (renamedFrom.has(old)) errors.push(`${label}: "${old}" is already claimed by another item`);
    else renamedFrom.add(old);
  }

  const proofCommits = verifyGitCommits ? checkProofCommits(root, proofs, errors) : 0;

  // Validate decisions.json
  const decisionIds = new Set();
  if (!isPlainObject(decisions)) {
    errors.push('decisions.json: must be a JSON object');
  } else {
    checkAllowedKeys(decisions, ALLOWED_DECISIONS_KEYS, 'decisions.json', errors);
    if (decisions.version !== DECISIONS_VERSION) {
      errors.push(`decisions.json.version: must be ${DECISIONS_VERSION}`);
    }
    if (!Array.isArray(decisions.entries)) {
      errors.push('decisions.json.entries: must be an array');
    } else {
      for (const entry of decisions.entries) {
        if (!isPlainObject(entry)) {
          errors.push('decisions.json.entries[]: must be an object');
          continue;
        }
        const label = `decision(${entry.id ?? 'unknown'})`;
        checkAllowedKeys(entry, ALLOWED_DECISION_ENTRY_KEYS, label, errors);
        if (typeof entry.id !== 'string' || !ENTRY_ID_RE.test(entry.id)) {
          errors.push(`${label}.id: must match /^[a-z0-9][a-z0-9_-]*$/`);
        } else if (decisionIds.has(entry.id)) {
          errors.push(`${label}.id: duplicate decision id "${entry.id}"`);
        } else {
          decisionIds.add(entry.id);
        }
        if (!DECISION_KINDS.includes(entry.kind)) {
          errors.push(`${label}.kind: must be one of ${DECISION_KINDS.join(', ')}`);
        }
        if (typeof entry.date !== 'string' || !DATE_RE.test(entry.date)) {
          errors.push(`${label}.date: must be YYYY-MM-DD`);
        }
        checkText(entry.title, 80, `${label}.title`, errors);
        checkText(entry.now, policy.max_gap_chars, `${label}.now`, errors);
        if (entry.kind === 'changed') {
          checkText(entry.was, policy.max_gap_chars, `${label}.was`, errors);
        } else if (entry.was !== undefined) {
          checkText(entry.was, policy.max_gap_chars, `${label}.was`, errors);
        }
        if (entry.item_ids !== undefined) {
          if (!Array.isArray(entry.item_ids)) {
            errors.push(`${label}.item_ids: must be an array`);
          } else {
            for (const iid of entry.item_ids) {
              if (!itemIds.has(iid)) {
                errors.push(`${label}.item_ids: unknown item id "${iid}"`);
              } else if (entry.kind === 'gate') {
                const target = map.items.find((x) => x.id === iid);
                if (target?.dialogue === 'aligned') {
                  errors.push(
                    `item(${iid}).dialogue: cannot be "aligned" while open gate "${entry.id}" references it`,
                  );
                }
              }
            }
          }
        }
      }
    }
  }

  errors.push(...validateQa(qa, map));

  // Real repo drift: Cargo workspace member coverage
  let workspaceMembers = [];
  if (workspace === 'cargo') {
    const parsed = parseCargoWorkspaceMembers(root);
    if (!parsed) {
      errors.push('workspace(cargo): missing Cargo.toml or [workspace] section at repository root');
    } else if (parsed.members.length === 0) {
      errors.push('workspace(cargo): [workspace].members is empty');
    } else {
      workspaceMembers = parsed.members;
      for (const member of parsed.members) {
        if (!isMemberCovered(member, allEngineLivePaths)) {
          errors.push(
            `workspace(cargo): uncovered crate "${member}" — add it to an engine's live_paths`,
          );
        }
      }
    }
  }

  // Optional generated doc drift check
  if (checkDoc && errors.length === 0) {
    const expected = renderDesignMapDoc(loaded);
    const fullDocPath = resolve(root, docPath);
    if (!existsSync(fullDocPath)) {
      errors.push(
        `doc drift: missing ${docPath} — run \`design-map build --write-doc\` to generate it`,
      );
    } else {
      const actual = readFileSync(fullDocPath, 'utf8');
      if (actual !== expected) {
        errors.push(
          `doc drift: ${docPath} is out of date — run \`design-map build --write-doc\` to sync`,
        );
      }
    }
  }

  if (errors.length > 0) {
    throw new DesignMapError(
      `Design map validation failed (${errors.length} issue${errors.length === 1 ? '' : 's'}):\n${errors.map((e) => `  - ${e}`).join('\n')}`,
      { code: 'VALIDATION_FAILED', issues: errors },
    );
  }

  return {
    project: map.project.name,
    engines: map.engines.filter((e) => e.group === 'module').length,
    pillarsCount: map.engines.filter((e) => e.group === 'pillar').length,
    mechanisms: map.items.filter((x) => x.kind === 'mechanism').length,
    pillars: map.items.filter((x) => x.kind === 'pillar').length,
    evidence: evidence.size,
    decisions: decisions.entries.length,
    workspaceMembers: workspaceMembers.length,
    docChecked: checkDoc,
    proofCommits,
    ...(qa && { qaFeatures: qa.features.length, qaScenarios: qaScenarios(qa).length }),
  };
}
