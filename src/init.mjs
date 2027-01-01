import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  DECISIONS_VERSION,
  DEFAULT_POLICY,
  DESIGN_MAP_DIR,
  MAP_VERSION,
  PRIVATE_RE,
  WORKSPACES,
  DesignMapError,
  parseCargoWorkspaceMembers,
  writeFileAtomic,
} from './schema.mjs';

export const REUSABLE_WORKFLOW_PIN = '3c5bd73edc42a4ce016aba640c16484bdac47434';

function toSlug(name) {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return /^[a-z]/.test(cleaned) ? cleaned : `app-${cleaned || 'project'}`;
}

function detectWorkspace(repoDir) {
  const cargo = parseCargoWorkspaceMembers(repoDir);
  if (cargo && cargo.members.length > 0) return { workspace: 'cargo', cargoMembers: cargo.members };
  if (existsSync(resolve(repoDir, 'package.json'))) return { workspace: 'npm', cargoMembers: [] };
  return { workspace: 'none', cargoMembers: [] };
}

function detectRepoSlug(repoDir, fallbackId) {
  try {
    const raw = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const match = raw.match(/[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/);
    if (match && !PRIVATE_RE.test(match[1])) return match[1];
  } catch {
    // No git remote configured; fall back to local slug.
  }
  return `org/${fallbackId}`;
}

function detectStarterLivePaths(repoDir, cargoMembers) {
  if (cargoMembers.length > 0) return cargoMembers;
  for (const candidate of ['src', 'crates', 'packages', 'apps', 'lib', 'README.md']) {
    const full = resolve(repoDir, candidate);
    if (existsSync(full) && (statSync(full).isDirectory() || statSync(full).isFile())) {
      return [candidate];
    }
  }
  return [`${DESIGN_MAP_DIR}/POLICY.md`];
}

function buildPolicyMarkdown(projectName, workspace) {
  const rustRules =
    workspace === 'cargo'
      ? `
## Local Rust Build Rules (Fast Feedback)

- Prefer \`cargo check\` over \`cargo build\` during iterative edits.
- Scope tests to changed crates with \`cargo test -p <crate>\` (or \`cargo nextest run -p <crate>\`). Run full \`--workspace\` only once before opening a PR.
- Use \`sccache\` when running parallel agent worktrees so dependency builds are shared.
- Never bypass CI by adding \`#[ignore]\` or deleting tests.
`
      : '';
  const rustSnippet =
    workspace === 'cargo'
      ? `\n- While iterating in Rust, use \`cargo check\` and \`cargo test -p <crate>\` (or \`cargo nextest\`); run full \`--workspace\` once before opening a PR.`
      : '';
  return `# ${projectName} Documentation & Design Map Policy

This repository treats \`.design-map/\` as the single source of truth for architectural intent, anti-shallow implementation gates, and decision history.

## Core Rules

1. **No long spec docs (\`long_spec_docs: forbidden\`):** Do not create sprawling design docs or duplicate wiki pages. Capture intent in normalized \`.design-map/map.json\` items.
2. **Constitutional ADRs only (\`adr_mode: constitutional-only\`):** Reserve numbered ADRs (\`0001\`, \`0002\`, ...) for durable system boundaries and invariants, never routine feature plans.
3. **Strict length budgets:**
   - \`scene\` <= 140 chars
   - \`must_keep\`, \`not_enough\`, \`done_when\` bullets <= 110 chars
   - \`current_gap\` and decision lines <= 160 chars
4. **Anti-shallow Pre-Code Gate:** Before coding any mapped item, confirm \`dialogue\` is \`aligned\` (never code while \`needed\` or an open gate exists), open or reuse its tracking issue with \`design-map issue open <id>\`, run \`design-map brief <id> --agent\`, produce the 1:1 mapping table against \`live_paths\`, answer every \`not_enough\` failure mode, and write red \`(test)\` cases first.
5. **Proof required for \`verified\` (never delete completed cards):** When a PR closes the issue (\`Closes #<n>\`), keep the card permanently and promote it to \`verified\` with \`proof: { commit, checked_at, evidence }\`.
6. **Zero drift:** Every \`live_paths\` entry must exist in the repository. Cargo workspaces must cover every workspace member in \`engines[].live_paths\`.
7. **Release planning:** Set each item's \`milestone\` to a declared milestone ID. Set \`github_milestone\` on the milestone when GitHub uses a different title.
${rustRules}
## AGENTS.md Snippet

Paste this block into your repository's \`AGENTS.md\`:

\`\`\`markdown
## Design Map Workflow

- Source of truth: \`.design-map/map.json\` and \`.design-map/decisions.json\`. Do not write long spec docs.
- Before implementing a mapped item, run \`design-map brief <id> --agent\` and satisfy its Pre-Code Gate.
- Only edit paths listed under \`live_paths\`; never treat \`ignore_paths\` as a specification.
- Before opening a PR, run \`design-map check --check-doc\` (and \`design-map build --write-doc\` if \`map.json\` changed).
- Never mark an item \`verified\` without a real commit SHA, date, and verification evidence in \`proof\`.${rustSnippet}
\`\`\`
`;
}

function buildWorkflowYaml() {
  return `name: Design Map & Workflow Checks

on:
  pull_request:
  push:
    branches: [main]

permissions: {}

jobs:
  lint-workflows:
    permissions:
      contents: read
    uses: thisisjun786/t3-daedalus/.github/workflows/reusable-lint-workflows.yml@${REUSABLE_WORKFLOW_PIN} # v0.2.1

  design-map:
    permissions:
      contents: read
    uses: thisisjun786/t3-daedalus/.github/workflows/reusable-design-map.yml@${REUSABLE_WORKFLOW_PIN} # v0.2.1
    with:
      # Set check_doc: true once docs/DESIGN-MAP.md is generated via \`daedalus build --write-doc\`.
      check_doc: false
`;
}

export function initDesignMap(
  repoDir = process.cwd(),
  { name, repo, workspace, force = false } = {},
) {
  const root = resolve(repoDir);
  const dirName = basename(root);
  const projectName = (name ?? dirName).trim();
  const projectId = toSlug(projectName);

  const detected = detectWorkspace(root);
  const chosenWorkspace = workspace ?? detected.workspace;
  if (!WORKSPACES.includes(chosenWorkspace)) {
    throw new DesignMapError(
      `Invalid workspace "${chosenWorkspace}". Expected one of: ${WORKSPACES.join(', ')}`,
      { code: 'INVALID_OPTION' },
    );
  }

  const cargoMembers =
    chosenWorkspace === 'cargo'
      ? (parseCargoWorkspaceMembers(root)?.members ?? [])
      : [];
  const projectRepo = (repo ?? detectRepoSlug(root, projectId)).trim();
  const today = new Date().toISOString().slice(0, 10);
  const starterPaths = detectStarterLivePaths(root, cargoMembers);

  const mapJson = {
    version: MAP_VERSION,
    project: {
      id: projectId,
      name: projectName,
      repo: projectRepo,
      workspace: chosenWorkspace,
      issue_language: 'en',
    },
    policy: { ...DEFAULT_POLICY, require_milestone: true },
    milestones: [{ id: 'first-release', label: '첫 출시' }],
    engines: [
      {
        id: 'core',
        group: 'module',
        name: 'Core',
        alias: '핵심 모듈',
        role: 'Primary executable codebase covered by the design map.',
        live_paths: starterPaths,
        ignore_paths: [],
      },
      {
        id: 'architecture',
        group: 'pillar',
        name: 'Architecture',
        alias: '횡단 원칙',
        role: 'Cross-cutting invariants and operational guardrails.',
        live_paths: [],
        ignore_paths: [],
      },
    ],
    items: [
      {
        id: 'core/bootstrap-guard',
        milestone: 'first-release',
        kind: 'mechanism',
        tier: 'P0',
        engine: 'core',
        title: '핵심 경계와 초기 동작 검증',
        refs: [],
        adrs: [],
        status: 'planned',
        scene: '초기 구조를 설계 지도에 연결해 코드와 문서의 드리프트를 구조적으로 막는다.',
        must_keep: [
          '살아있는 코드 경로만 진실의 원천으로 취급한다',
          '모든 완료 조건은 재현 가능한 자동 테스트로 증명한다',
        ],
        not_enough: [
          '장문 스펙 문서만 작성하고 실행 테스트 없이 완료 처리',
          '실제 코드 경로와 어긋난 모듈 정의를 방치',
        ],
        current_gap: '초기 스캐폴드 상태이므로 실제 핵심 메커니즘 항목으로 교체해야 한다.',
        evidence: [],
        target_repo: projectRepo,
        live_paths: [starterPaths[0]],
        ignore_paths: [],
        done_when: [
          '핵심 모듈 경계 테스트가 실패 후 통과한다 (test)',
          '설계 지도 검증과 드리프트 체크가 통과한다 (test)',
        ],
        issues: [],
      },
    ],
  };

  const decisionsJson = {
    version: DECISIONS_VERSION,
    entries: [
      {
        id: 'adopt-design-map',
        kind: 'decided',
        date: today,
        title: '설계 지도 기반 문서 정책 채택',
        now: '장문 스펙 대신 .design-map/ 정규화 카드와 헌법 ADR만 유지한다.',
        item_ids: ['core/bootstrap-guard'],
      },
    ],
  };

  const targets = [
    {
      rel: `${DESIGN_MAP_DIR}/POLICY.md`,
      content: buildPolicyMarkdown(projectName, chosenWorkspace),
    },
    {
      rel: `${DESIGN_MAP_DIR}/map.json`,
      content: `${JSON.stringify(mapJson, null, 2)}\n`,
    },
    {
      rel: `${DESIGN_MAP_DIR}/decisions.json`,
      content: `${JSON.stringify(decisionsJson, null, 2)}\n`,
    },
    {
      rel: '.github/workflows/design-map.yml',
      content: buildWorkflowYaml(),
    },
  ];

  const created = [];
  const skipped = [];
  const overwritten = [];

  for (const target of targets) {
    const abs = resolve(root, target.rel);
    const existed = existsSync(abs);
    if (existed && !force) {
      skipped.push(target.rel);
      continue;
    }
    writeFileAtomic(abs, target.content);
    if (existed) overwritten.push(target.rel);
    else created.push(target.rel);
  }

  return {
    root,
    projectId,
    workspace: chosenWorkspace,
    created,
    skipped,
    overwritten,
  };
}
