import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

export const DESIGN_MAP_DIR = '.design-map';
export const MAP_VERSION = 2;
export const DECISIONS_VERSION = 1;

export const WORKSPACES = ['cargo', 'npm', 'none'];
export const ENGINE_GROUPS = ['module', 'pillar'];
export const KINDS = ['mechanism', 'pillar'];
export const KIND_LABEL = {
  mechanism: '모듈 메커니즘',
  pillar: '횡단 원칙',
};

export const TIERS = ['P0', 'P1', 'P2'];
export const TIER_LABEL = {
  P0: 'P0 지금 필수',
  P1: 'P1 공개 전',
  P2: 'P2 확장',
};

export const STATUSES = ['shallow', 'in_progress', 'planned', 'verified'];
export const STATUS_LABEL = {
  shallow: '겉핥기',
  in_progress: '구현 중',
  planned: '구현 전',
  verified: '검증됨',
};

/** Why a card needs no QA scenario. process-only is reserved for pillars. */
export const QA_EXEMPTIONS = ['library-only', 'process-only'];

export const DIALOGUES = ['needed', 'aligned'];
export const DIALOGUE_LABEL = {
  needed: '대담 필요',
  aligned: '대담 완료',
};

export function effectiveDialogue(item, decisionsEntries = []) {
  if (
    Array.isArray(decisionsEntries) &&
    decisionsEntries.some(
      (d) => d?.kind === 'gate' && Array.isArray(d.item_ids) && d.item_ids.includes(item?.id),
    )
  ) {
    return 'needed';
  }
  return item?.dialogue === 'needed' ? 'needed' : 'aligned';
}

export const DECISION_KINDS = ['gate', 'changed', 'decided'];
export const DECISION_KIND_LABEL = {
  gate: '확인 필요',
  changed: '바뀐 결정',
  decided: '정한 것',
};

export const DEFAULT_POLICY = Object.freeze({
  max_scene_chars: 140,
  max_bullet_chars: 110,
  max_gap_chars: 160,
  adr_mode: 'constitutional-only',
  long_spec_docs: 'forbidden',
  require_proof_for_verified: true,
});

export const POLICY_CEILING = Object.freeze({
  max_scene_chars: 140,
  max_bullet_chars: 110,
  max_gap_chars: 160,
});

export const ARRAY_LIMITS = Object.freeze({
  mustKeep: [2, 5],
  notEnough: [2, 4],
  doneWhen: [2, 8],
});

// Assembled dynamically so the repository itself contains no literal private-path or domain tokens.
export const PRIVATE_RE = new RegExp(
  [
    '\\/U' + 'sers\\/',
    '\\/Vol' + 'umes\\/',
    // Absolute form only, so a repo path such as src/home/index.ts stays legal.
    '(?<![\\w.-])\\/ho' + 'me\\/',
    't3-' + 'thread:\\/\\/',
    '\\.ts' + '\\.net\\b',
    '[\\w.+-]+@[\\w.-]+\\.[A-Za-z]{2,}',
  ].join('|'),
  'i',
);

export const ALLOWED_MAP_KEYS = new Set(['version', 'project', 'policy', 'engines', 'milestones', 'items']);
export const ALLOWED_PROJECT_KEYS = new Set(['id', 'name', 'repo', 'workspace', 'issue_language']);
export const ALLOWED_MILESTONE_KEYS = new Set(['id', 'label', 'version', 'note', 'github_milestone']);
export const ALLOWED_POLICY_KEYS = new Set([
  'max_scene_chars',
  'max_bullet_chars',
  'max_gap_chars',
  'adr_mode',
  'long_spec_docs',
  'require_proof_for_verified',
  'require_milestone',
]);
export const ALLOWED_ENGINE_KEYS = new Set([
  'id',
  'group',
  'name',
  'alias',
  'role',
  'live_paths',
  'ignore_paths',
]);
export const ALLOWED_ITEM_KEYS = new Set([
  'id',
  'renamed_from',
  'kind',
  'tier',
  'engine',
  'title',
  'en_title',
  'milestone',
  'refs',
  'adrs',
  'status',
  'dialogue',
  'scene',
  'must_keep',
  'not_enough',
  'current_gap',
  'evidence',
  'decision_lines',
  'target_repo',
  'live_paths',
  'ignore_paths',
  'done_when',
  'issues',
  'proof',
  'qa_exempt',
]);
export const ALLOWED_PROOF_KEYS = new Set(['commit', 'checked_at', 'evidence']);
export const ALLOWED_DECISION_LINE_KEYS = new Set(['name', 'line']);
export const ALLOWED_DECISIONS_KEYS = new Set(['version', 'entries']);
export const ALLOWED_DECISION_ENTRY_KEYS = new Set([
  'id',
  'kind',
  'date',
  'title',
  'now',
  'was',
  'item_ids',
]);
export const ALLOWED_EVIDENCE_KEYS = new Set([
  'ref',
  'kind',
  'date',
  'finding',
  'takeaway',
  'avoid',
  'question',
  'limit',
  'url',
]);

export function milestoneLabel({ version, label }) {
  return version && !label.includes(version) ? `${version} · ${label}` : label;
}

export class DesignMapError extends Error {
  constructor(message, { code = 'DESIGN_MAP_ERROR', issues = [] } = {}) {
    super(message);
    this.name = 'DesignMapError';
    this.code = code;
    this.issues = issues;
  }
}

export function resolveDesignMapDir(repoDir = process.cwd()) {
  const root = resolve(repoDir);
  return { root, dir: resolve(root, DESIGN_MAP_DIR) };
}

export function readJsonFile(filePath, label) {
  if (!existsSync(filePath)) {
    throw new DesignMapError(`Missing required file: ${label}`, { code: 'MISSING_FILE' });
  }
  let rawText;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new DesignMapError(`Cannot read ${label}: ${err.message}`, { code: 'READ_ERROR' });
  }
  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw new DesignMapError(`Invalid JSON in ${label}: ${err.message}`, { code: 'INVALID_JSON' });
  }
}

export function loadDesignMap(repoDir = process.cwd()) {
  const { root, dir } = resolveDesignMapDir(repoDir);
  if (!existsSync(dir)) {
    throw new DesignMapError(`No ${DESIGN_MAP_DIR}/ directory found in ${root}`, {
      code: 'MISSING_DIR',
    });
  }

  const map = readJsonFile(resolve(dir, 'map.json'), `${DESIGN_MAP_DIR}/map.json`);
  const decisions = readJsonFile(
    resolve(dir, 'decisions.json'),
    `${DESIGN_MAP_DIR}/decisions.json`,
  );

  const evidence = new Map();
  const evidenceDir = resolve(dir, 'evidence');
  if (existsSync(evidenceDir) && statSync(evidenceDir).isDirectory()) {
    const entries = readdirSync(evidenceDir).sort();
    for (const file of entries) {
      if (extname(file) !== '.json') continue;
      const id = basename(file, '.json');
      const data = readJsonFile(
        resolve(evidenceDir, file),
        `${DESIGN_MAP_DIR}/evidence/${file}`,
      );
      evidence.set(id, data);
    }
  }

  return { root, dir, map, decisions, evidence };
}

export function collectLinkedDecisions(item, decisionsEntries = []) {
  const out = [];
  const seen = new Set();

  if (Array.isArray(item.decision_lines)) {
    for (const d of item.decision_lines) {
      const key = `${d.name}\0${d.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name: d.name, line: d.line, kind: 'decided', date: '' });
    }
  }

  for (const entry of decisionsEntries) {
    if (!Array.isArray(entry.item_ids) || !entry.item_ids.includes(item.id)) continue;
    const key = `${entry.title}\0${entry.now}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: entry.id,
      name: entry.title,
      line: entry.now,
      was: entry.was,
      kind: entry.kind,
      date: entry.date,
    });
  }

  return out;
}

export function normalizeRepoPath(p) {
  return p
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

export function writeFileAtomic(filePath, content, { mode } = {}) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', ...(mode !== undefined && { mode }) });
  renameSync(tmpPath, filePath);
}

function stripTomlComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!quote && (ch === '"' || ch === "'")) {
      quote = ch;
    } else if (quote === ch) {
      quote = null;
    } else if (!quote && ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function extractTomlStringArray(sectionText, key) {
  const re = new RegExp(`(?:^|\\n)\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`);
  const match = sectionText.match(re);
  if (!match) return [];
  const items = [];
  const strRe = /"([^"]+)"|'([^']+)'/g;
  let m;
  while ((m = strRe.exec(match[1])) !== null) {
    items.push(normalizeRepoPath(m[1] ?? m[2]));
  }
  return items;
}

function expandWorkspacePattern(repoDir, pattern) {
  if (!pattern.includes('*')) return [pattern];
  const parts = pattern.split('/');
  const starIdx = parts.indexOf('*');
  if (starIdx === -1) return [pattern];
  const prefix = parts.slice(0, starIdx).join('/');
  const suffix = parts.slice(starIdx + 1).join('/');
  const baseDir = prefix ? resolve(repoDir, prefix) : resolve(repoDir);
  if (!existsSync(baseDir) || !statSync(baseDir).isDirectory()) return [];

  const matched = [];
  for (const entry of readdirSync(baseDir).sort()) {
    const candidateRel = normalizeRepoPath(
      [prefix, entry, suffix].filter(Boolean).join('/'),
    );
    const candidateAbs = resolve(repoDir, candidateRel);
    if (
      existsSync(candidateAbs) &&
      statSync(candidateAbs).isDirectory() &&
      existsSync(join(candidateAbs, 'Cargo.toml'))
    ) {
      matched.push(candidateRel);
    }
  }
  return matched;
}

export function parseCargoWorkspaceMembers(repoDir) {
  const cargoTomlPath = resolve(repoDir, 'Cargo.toml');
  if (!existsSync(cargoTomlPath)) return null;

  const raw = readFileSync(cargoTomlPath, 'utf8');
  const cleanedLines = raw.split(/\r?\n/).map(stripTomlComment);

  let inWorkspace = false;
  const workspaceLines = [];
  for (const line of cleanedLines) {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      if (trimmed === '[workspace]') {
        inWorkspace = true;
        continue;
      }
      if (inWorkspace) break;
    }
    if (inWorkspace) workspaceLines.push(line);
  }

  if (!workspaceLines.length) return null;
  const sectionText = workspaceLines.join('\n');
  const rawMembers = extractTomlStringArray(sectionText, 'members');
  const excluded = new Set(extractTomlStringArray(sectionText, 'exclude'));

  const resolved = new Set();
  for (const pattern of rawMembers) {
    for (const member of expandWorkspacePattern(repoDir, pattern)) {
      if (!excluded.has(member)) resolved.add(member);
    }
  }

  return {
    members: [...resolved].sort(),
    rawMembers,
    excluded: [...excluded].sort(),
  };
}

