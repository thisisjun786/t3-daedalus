import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { REUSABLE_WORKFLOW_PIN, initDesignMap } from '../src/init.mjs';
import { checkDesignMap } from '../src/check.mjs';
import { listSummary, renderBrief } from '../src/brief.mjs';
import { buildSite } from '../src/build.mjs';
import { openIssue } from '../src/issue.mjs';
import { DEFAULT_POLICY, DesignMapError } from '../src/schema.mjs';

const BIN_PATH = fileURLToPath(new URL('../bin/design-map.mjs', import.meta.url));

function makeTempRepo(prefix = 'design-map-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeJson(filePath, data) {
  mkdirSync(resolve(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function createValidRepo({ workspace = 'none' } = {}) {
  const root = makeTempRepo();
  mkdirSync(join(root, 'crates/runtime/src'), { recursive: true });
  writeFileSync(join(root, 'crates/runtime/src/lib.rs'), 'pub fn run() {}\n', 'utf8');
  writeFileSync(join(root, 'crates/runtime/Cargo.toml'), '[package]\nname = "runtime"\n', 'utf8');

  if (workspace === 'cargo') {
    writeFileSync(
      join(root, 'Cargo.toml'),
      '[workspace]\nmembers = [\n  "crates/runtime",\n]\n',
      'utf8',
    );
  }

  writeJson(join(root, '.design-map/evidence/ev-loop.json'), {
    ref: 'ref-runtime',
    kind: 'code-audit',
    date: '2026-04-01',
    finding: 'Turn loop drains pending tool calls before finalizing assistant output.',
    question: 'How does cancellation abort an in-flight tool batch?',
    limit: 'Does not cover cross-node retries.',
    url: 'https://example.org/ref-runtime/blob/main/src/loop.rs',
  });

  writeJson(join(root, '.design-map/map.json'), {
    version: 2,
    project: {
      id: 'demo-app',
      name: 'Demo App',
      repo: 'org/demo-app',
      workspace,
    },
    policy: { ...DEFAULT_POLICY },
    engines: [
      {
        id: 'runtime',
        group: 'module',
        name: 'Runtime',
        alias: '실행 엔진',
        role: 'Executes agent turns and drains tool calls deterministically.',
        live_paths: ['crates/runtime'],
        ignore_paths: ['legacy/runtime'],
      },
      {
        id: 'boundaries',
        group: 'pillar',
        name: 'Boundaries',
        alias: '경계 원칙',
        role: 'Keeps core boundaries explicit and testable.',
        live_paths: [],
        ignore_paths: [],
      },
    ],
    items: [
      {
        id: 'runtime/turn-drain',
        kind: 'mechanism',
        tier: 'P0',
        engine: 'runtime',
        title: '도구 호출 완료 후 턴 종료',
        refs: ['ref-runtime'],
        adrs: ['0001'],
        status: 'shallow',
        scene: '도구 실행이 끝날 때까지 응답을 조기 종료하지 않고 상태를 일관되게 유지한다.',
        must_keep: [
          '진행 중인 도구 배치가 모두 완료된 뒤 최종 응답을 기록한다',
          '취소 신호가 오면 부분 결과를 명시적 중단 상태로 기록한다',
        ],
        not_enough: [
          '단일 도구 호출만 통과시키고 배치 드레인을 생략',
          '취소 경로를 테스트 없이 예외 삼킴으로 처리',
        ],
        current_gap: '배치 중간 취소 시 미완료 도구 상태가 고아 레코드로 남는다.',
        evidence: ['ev-loop'],
        decision_lines: [
          {
            name: '취소 정책',
            line: '취소된 도구 호출은 실패가 아닌 cancelled 상태로 기록한다.',
          },
        ],
        target_repo: 'org/demo-app',
        live_paths: ['crates/runtime/src/lib.rs'],
        ignore_paths: ['legacy/runtime'],
        done_when: [
          '배치 도구 완료 전 조기 종료를 차단한다 (test)',
          '중간 취소 시 cancelled 레코드가 남는다 (test)',
        ],
        issues: [42],
      },
      {
        id: 'boundaries/strict-check',
        kind: 'pillar',
        tier: 'P1',
        engine: 'boundaries',
        title: '경계 검증 게이트',
        refs: [],
        adrs: ['0002'],
        status: 'verified',
        scene: '모든 외부 입력을 경계에서 파싱해 내부 로직의 방어 분기를 제거한다.',
        must_keep: [
          '외부 입력 파싱은 경계 모듈 한 곳에서 수행한다',
          '검증 실패 시 구체적 필드 경로를 반환한다',
        ],
        not_enough: [
          '내부 함수마다 중복 null 체크를 흩뿌림',
          '검증 오류를 일반 문자열 하나로 뭉개서 반환',
        ],
        evidence: [],
        target_repo: 'org/demo-app',
        live_paths: ['crates/runtime'],
        ignore_paths: [],
        done_when: [
          '잘못된 경계 입력이 구체적 코드와 함께 거부된다 (test)',
          '경계 외 중복 파싱이 없음을 정적 검사로 확인한다 (check)',
        ],
        issues: [],
        proof: {
          commit: '1a2b3c4d',
          checked_at: '2026-04-02',
          evidence: 'cargo test --workspace passed (42/42)',
        },
      },
    ],
  });

  writeJson(join(root, '.design-map/decisions.json'), {
    version: 1,
    entries: [
      {
        id: 'gate-cancel-timeout',
        kind: 'gate',
        date: '2026-04-03',
        title: '취소 대기 타임아웃 기준 확정 필요',
        now: '도구 강제 중단 전 유예 시간을 5초로 둘지 15초로 둘지 결정해야 한다.',
        item_ids: ['runtime/turn-drain'],
      },
      {
        id: 'changed-policy-docs',
        kind: 'changed',
        date: '2026-04-02',
        title: '스펙 문서 대신 설계 지도 카드 사용',
        now: '모든 메커니즘 의도는 .design-map/map.json 카드로만 유지한다.',
        was: '기능마다 docs/specs/*.md 장문 문서를 작성했다.',
        item_ids: ['boundaries/strict-check'],
      },
    ],
  });

  return root;
}

describe('design-map init', () => {
  it('scaffolds valid .design-map + workflow and is idempotent on repeat runs', () => {
    const root = makeTempRepo();
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src/index.mjs'), 'export const ok = true;\n', 'utf8');

      const first = initDesignMap(root, { name: 'Sample Repo', repo: 'org/sample-repo' });
      assert.equal(first.created.length, 4);
      assert.equal(first.skipped.length, 0);
      assert.ok(existsSync(join(root, '.design-map/map.json')));
      assert.ok(existsSync(join(root, '.design-map/decisions.json')));
      assert.ok(existsSync(join(root, '.design-map/POLICY.md')));
      assert.ok(existsSync(join(root, '.github/workflows/design-map.yml')));
      const workflowYaml = readFileSync(join(root, '.github/workflows/design-map.yml'), 'utf8');
      assert.match(REUSABLE_WORKFLOW_PIN, /^[0-9a-f]{40}$/);
      assert.match(workflowYaml, /^permissions: \{\}$/m);
      assert.ok(
        workflowYaml.includes(
          `uses: thisisjun786/t3-daedalus/.github/workflows/reusable-lint-workflows.yml@${REUSABLE_WORKFLOW_PIN} # v0.2.1`,
        ),
      );
      assert.ok(
        workflowYaml.includes(
          `uses: thisisjun786/t3-daedalus/.github/workflows/reusable-design-map.yml@${REUSABLE_WORKFLOW_PIN} # v0.2.1`,
        ),
      );
      assert.doesNotMatch(workflowYaml, /@main\b/);

      // Scaffolded repo passes check immediately
      const checkRes = checkDesignMap(root);
      assert.equal(checkRes.project, 'Sample Repo');
      assert.equal(checkRes.mechanisms, 1);

      // Edit a file and verify second run does not overwrite it
      const policyPath = join(root, '.design-map/POLICY.md');
      writeFileSync(policyPath, '# Custom Policy\n', 'utf8');

      const second = initDesignMap(root, { name: 'Sample Repo', repo: 'org/sample-repo' });
      assert.equal(second.created.length, 0);
      assert.equal(second.skipped.length, 4);
      assert.equal(readFileSync(policyPath, 'utf8'), '# Custom Policy\n');

      // --force overwrites existing files
      const forced = initDesignMap(root, {
        name: 'Sample Repo',
        repo: 'org/sample-repo',
        force: true,
      });
      assert.equal(forced.overwritten.length, 4);
      assert.match(readFileSync(policyPath, 'utf8'), /AGENTS\.md Snippet/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('auto-detects Cargo workspace members during init so check passes immediately', () => {
    const root = makeTempRepo();
    try {
      mkdirSync(join(root, 'crates/alpha'), { recursive: true });
      mkdirSync(join(root, 'crates/beta'), { recursive: true });
      writeFileSync(join(root, 'crates/alpha/Cargo.toml'), '[package]\nname = "alpha"\n', 'utf8');
      writeFileSync(join(root, 'crates/beta/Cargo.toml'), '[package]\nname = "beta"\n', 'utf8');
      writeFileSync(
        join(root, 'Cargo.toml'),
        '[workspace]\nmembers = ["crates/alpha", "crates/beta"]\n',
        'utf8',
      );

      const res = initDesignMap(root, { name: 'Cargo Demo', repo: 'org/cargo-demo' });
      assert.equal(res.workspace, 'cargo');

      const checked = checkDesignMap(root);
      assert.equal(checked.workspaceMembers, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('design-map check', () => {
  it('passes on a valid project with evidence, decisions, and verified proof', () => {
    const root = createValidRepo();
    try {
      const result = checkDesignMap(root);
      assert.equal(result.project, 'Demo App');
      assert.equal(result.engines, 1);
      assert.equal(result.mechanisms, 1);
      assert.equal(result.pillars, 1);
      assert.equal(result.evidence, 1);
      assert.equal(result.decisions, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on fake verified status without proof', () => {
    const root = createValidRepo();
    try {
      const mapPath = join(root, '.design-map/map.json');
      const map = JSON.parse(readFileSync(mapPath, 'utf8'));
      map.items[0].status = 'verified';
      delete map.items[0].proof;
      writeJson(mapPath, map);

      assert.throws(
        () => checkDesignMap(root),
        (err) => {
          assert.ok(err instanceof DesignMapError);
          assert.equal(err.code, 'VALIDATION_FAILED');
          assert.match(err.message, /verified status requires proof/);
          return true;
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on length overflow in scene, bullets, and current_gap', () => {
    const root = createValidRepo();
    try {
      const mapPath = join(root, '.design-map/map.json');
      const map = JSON.parse(readFileSync(mapPath, 'utf8'));
      map.items[0].scene = '가'.repeat(141);
      map.items[0].must_keep[0] = '나'.repeat(111);
      map.items[0].current_gap = '다'.repeat(161);
      writeJson(mapPath, map);

      assert.throws(
        () => checkDesignMap(root),
        (err) => {
          assert.ok(err instanceof DesignMapError);
          assert.match(err.message, /scene: exceeds max length \(141\/140 chars\)/);
          assert.match(err.message, /must_keep: exceeds max length \(111\/110 chars\)/);
          assert.match(err.message, /current_gap: exceeds max length \(161\/160 chars\)/);
          return true;
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on missing live_paths drift', () => {
    const root = createValidRepo();
    try {
      const mapPath = join(root, '.design-map/map.json');
      const map = JSON.parse(readFileSync(mapPath, 'utf8'));
      map.items[0].live_paths = ['crates/runtime/src/does-not-exist.rs'];
      writeJson(mapPath, map);

      assert.throws(
        () => checkDesignMap(root),
        (err) => {
          assert.ok(err instanceof DesignMapError);
          assert.match(err.message, /live path does not exist in repo/);
          return true;
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces done_when evidence suffixes ((test), (check), (file)) across mechanism and pillar', () => {
    const root = createValidRepo();
    try {
      const mapPath = join(root, '.design-map/map.json');
      const baseMap = JSON.parse(readFileSync(mapPath, 'utf8'));
      const mechIdx = baseMap.items.findIndex((i) => i.kind === 'mechanism');
      const pillarIdx = baseMap.items.findIndex((i) => i.kind === 'pillar');
      assert.ok(mechIdx >= 0 && pillarIdx >= 0);

      // 1. Mechanism allows (test) + (file); pillar allows (test), (check), and (file)
      const validMixed = structuredClone(baseMap);
      validMixed.items[mechIdx].done_when = [
        '배치 도구 완료 전 조기 종료를 차단한다 (test)',
        '스키마 산출물이 저장소에 커밋된다 (file)',
      ];
      validMixed.items[pillarIdx].done_when = [
        '경계 규칙 문서가 최신 상태로 유지된다 (file)',
        '경계 외 중복 파싱이 없음을 정적 검사로 확인한다 (check)',
      ];
      writeJson(mapPath, validMixed);
      assert.equal(checkDesignMap(root).mechanisms, 1);

      // 2. Mechanism rejects (file)-only without at least one (test)
      const mechFileOnly = structuredClone(baseMap);
      mechFileOnly.items[mechIdx].done_when = [
        '산출물 A가 저장소에 존재한다 (file)',
        '산출물 B가 저장소에 존재한다 (file)',
      ];
      writeJson(mapPath, mechFileOnly);
      assert.throws(
        () => checkDesignMap(root),
        (err) => {
          assert.ok(err instanceof DesignMapError);
          assert.match(err.message, /mechanism must include at least one "\(test\)" check/);
          return true;
        },
      );

      // 3. Mechanism rejects (check) and missing suffix
      for (const bad of ['Works (check)', 'Works']) {
        const mechBad = structuredClone(baseMap);
        mechBad.items[mechIdx].done_when[0] = bad;
        writeJson(mapPath, mechBad);
        assert.throws(
          () => checkDesignMap(root),
          (err) => {
            assert.ok(err instanceof DesignMapError);
            assert.match(err.message, /mechanism checks must end with "\(test\)" or "\(file\)"/);
            return true;
          },
        );
      }

      // 4. Pillar rejects missing/unknown suffix
      const pillarBad = structuredClone(baseMap);
      pillarBad.items[pillarIdx].done_when[1] = 'Reviewed';
      writeJson(mapPath, pillarBad);
      assert.throws(
        () => checkDesignMap(root),
        (err) => {
          assert.ok(err instanceof DesignMapError);
          assert.match(err.message, /pillar checks must end with "\(test\)", "\(check\)", or "\(file\)"/);
          return true;
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on uncovered Cargo workspace crate drift and passes when covered', () => {
    const root = createValidRepo({ workspace: 'cargo' });
    try {
      // Passes initially when crates/runtime is covered
      const ok = checkDesignMap(root);
      assert.equal(ok.workspaceMembers, 1);

      // Add a new Cargo workspace member without mapping it in engines[].live_paths
      mkdirSync(join(root, 'crates/storage/src'), { recursive: true });
      writeFileSync(join(root, 'crates/storage/Cargo.toml'), '[package]\nname = "storage"\n', 'utf8');
      writeFileSync(
        join(root, 'Cargo.toml'),
        '[workspace]\nmembers = [\n  "crates/*", # glob member\n]\n',
        'utf8',
      );

      assert.throws(
        () => checkDesignMap(root),
        (err) => {
          assert.ok(err instanceof DesignMapError);
          assert.match(err.message, /uncovered crate "crates\/storage"/);
          return true;
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on stale generated docs/DESIGN-MAP.md and passes after build --write-doc', () => {
    const root = createValidRepo();
    try {
      // Missing doc fails --check-doc
      assert.throws(
        () => checkDesignMap(root, { checkDoc: true }),
        (err) => {
          assert.match(err.message, /doc drift: missing docs\/DESIGN-MAP\.md/);
          return true;
        },
      );

      // Build with --write-doc syncs doc
      buildSite(root, { outDir: 'dist', writeDoc: true });
      const synced = checkDesignMap(root, { checkDoc: true });
      assert.equal(synced.docChecked, true);

      // Mutating docs/DESIGN-MAP.md makes --check-doc fail
      const docPath = join(root, 'docs/DESIGN-MAP.md');
      writeFileSync(docPath, `${readFileSync(docPath, 'utf8')}\nstale edit\n`, 'utf8');

      assert.throws(
        () => checkDesignMap(root, { checkDoc: true }),
        (err) => {
          assert.match(err.message, /doc drift: docs\/DESIGN-MAP\.md is out of date/);
          return true;
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects private paths and personal emails in content', () => {
    const root = createValidRepo();
    try {
      const mapPath = join(root, '.design-map/map.json');
      const map = JSON.parse(readFileSync(mapPath, 'utf8'));
      const privatePath = ['', 'U' + 'sers', 'alice', 'secret'].join('/');
      map.items[0].scene = `See ${privatePath} for private notes`;
      writeJson(mapPath, map);

      assert.throws(
        () => checkDesignMap(root),
        (err) => {
          assert.match(err.message, /contains forbidden private/);
          return true;
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('design-map evidence takeaway / avoid', () => {
  const lessons = {
    takeaway: '도구 배치를 모두 비운 뒤에만 턴을 닫는다.',
    avoid: '취소된 호출을 조용히 버리지 않는다.',
  };

  function withRepo(patch, run) {
    const root = createValidRepo();
    try {
      const evPath = join(root, '.design-map/evidence/ev-loop.json');
      writeJson(evPath, { ...JSON.parse(readFileSync(evPath, 'utf8')), ...patch });
      run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // Runs the viewer's own brief/detail functions against a minimal element stub.
  function loadViewer(bundle) {
    const html = readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    assert.doesNotThrow(() => new vm.Script(script));
    const constants = script.slice(script.indexOf('const STATUS = '), script.indexOf('const wide = '));
    const functions = script.slice(
      script.indexOf('function linkedDecisions('),
      script.indexOf('function collectFeed('),
    );
    const context = vm.createContext({
      bundle,
      navigator: {},
      icon: () => '',
      num: String,
      h: (tag, props, ...kids) => ({
        tag,
        props: props ?? {},
        kids: kids.flat(Infinity).filter(Boolean),
        addEventListener() {},
      }),
    });
    return vm.runInContext(`${constants}\n${functions}\n({ buildBrief, itemDetail })`, context);
  }

  const textOf = (node) => (typeof node === 'string' ? node : node.kids.map(textOf).join('|'));

  it('accepts valid values up to exactly 110 chars, together or alone', () => {
    withRepo(lessons, (root) => assert.equal(checkDesignMap(root).evidence, 1));
    withRepo({ takeaway: '가'.repeat(110) }, (root) => assert.equal(checkDesignMap(root).evidence, 1));
    withRepo({ avoid: '가'.repeat(110) }, (root) => assert.equal(checkDesignMap(root).evidence, 1));
  });

  for (const key of ['takeaway', 'avoid']) {
    it(`rejects overlong, private, empty, and non-string ${key}`, () => {
      const privatePath = ['', 'U' + 'sers', 'alice', 'secret'].join('/');
      const cases = [
        ['가'.repeat(111), 'exceeds max length \\(111/110 chars\\)'],
        [`See ${privatePath} notes`, 'contains forbidden private'],
        ['  ', 'must not be empty'],
        [7, 'must be a string'],
      ];
      for (const [value, message] of cases) {
        withRepo({ [key]: value }, (root) =>
          assert.throws(() => checkDesignMap(root), new RegExp(`evidence\\(ev-loop\\)\\.${key}: ${message}`)),
        );
      }
    });
  }

  it('renders lessons and marks only gate decisions as [확인 필요], identically in CLI and viewer', () => {
    withRepo(lessons, (root) => {
      const brief = execFileSync(
        process.execPath,
        [BIN_PATH, 'brief', 'runtime/turn-drain', '--dir', root, '--agent'],
        { encoding: 'utf8' },
      );
      assert.ok(brief.includes(`- **배울 점:** ${lessons.takeaway}`));
      assert.ok(brief.includes(`- **피할 점:** ${lessons.avoid}`));
      assert.ok(brief.includes('- **[확인 필요] [2026-04-03] 취소 대기 타임아웃 기준 확정 필요:** '));
      assert.ok(brief.includes('- **취소 정책:** '));

      const pillarBrief = renderBrief('boundaries/strict-check', { root, format: 'agent' });
      assert.ok(pillarBrief.includes('- **[2026-04-02] 스펙 문서 대신 설계 지도 카드 사용:** '));
      assert.doesNotMatch(pillarBrief, /확인 필요|배울 점|피할 점/);

      buildSite(root, { outDir: 'site' });
      const bundle = JSON.parse(readFileSync(join(root, 'site/bundle.json'), 'utf8'));
      const { buildBrief } = loadViewer(bundle);
      for (const format of ['agent', 'issue']) {
        assert.equal(
          buildBrief(bundle.items[0], format),
          renderBrief('runtime/turn-drain', { root, format }),
        );
      }
    });
  });

  it('keeps copyable milestone briefs identical to the CLI for declared and standalone releases', () => {
    withRepo({}, root => {
      const path = join(root, '.design-map/map.json');
      const map = JSON.parse(readFileSync(path, 'utf8'));
      for (const declarations of [undefined, [{ id: 'launch', label: '첫 출시', version: '0.0.1', note: '공개 전' }]]) {
        map.milestones = declarations;
        for (const item of map.items) item.milestone = declarations ? 'launch' : '0.0.1';
        writeJson(path, map);
        buildSite(root, { outDir: 'site' });
        const bundle = JSON.parse(readFileSync(join(root, 'site/bundle.json'), 'utf8'));
        const { buildBrief } = loadViewer(bundle);
        for (const format of ['agent', 'issue']) {
          assert.equal(buildBrief(bundle.items[0], format), renderBrief(map.items[0].id, { root, format }));
        }
      }
    });
  });

  it('groups viewer lessons by ref and hides the section when there are none', () => {
    withRepo(lessons, (root) => {
      buildSite(root, { outDir: 'site' });
      const bundle = JSON.parse(readFileSync(join(root, 'site/bundle.json'), 'utf8'));
      const { itemDetail } = loadViewer(bundle);
      const item = bundle.items[0];
      const [first] = item.evidence_details;
      item.evidence_details = [
        first,
        { ...first, id: 'ev-other', ref: 'ref-other', takeaway: undefined, avoid: '다른 레퍼런스의 함정' },
        { ...first, id: 'ev-same', takeaway: '같은 레퍼런스의 두 번째 교훈', avoid: undefined },
        { ...first, id: 'ev-plain', ref: 'ref-plain', takeaway: undefined, avoid: undefined },
      ];
      const section = itemDetail(item.id).node.kids.find(
        (n) => n.tag === 'section' && textOf(n).startsWith('레퍼런스에서 배운 점'),
      );
      assert.equal(
        textOf(section),
        [
          '레퍼런스에서 배운 점',
          'ref-runtime', '배울 점', lessons.takeaway, '피할 점', lessons.avoid,
          '배울 점', '같은 레퍼런스의 두 번째 교훈',
          'ref-other', '피할 점', '다른 레퍼런스의 함정',
        ].join('|'),
      );

      item.evidence_details = [{ ...first, takeaway: undefined, avoid: undefined }];
      assert.doesNotMatch(textOf(itemDetail(item.id).node), /레퍼런스에서 배운 점/);
    });
  });

  it('keeps the viewer at two tabs with no search box', () => {
    const html = readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
    assert.equal(html.match(/<a\b[^>]*\bdata-tab=/g)?.length, 2);
    assert.doesNotMatch(html, /<input\b|type="search"/i);
  });

  it('enforces two-axis dialogue state and rejects aligned items referenced by an open gate', () => {
    const root = createValidRepo();
    try {
      const mapPath = join(root, '.design-map/map.json');
      const map = JSON.parse(readFileSync(mapPath, 'utf8'));

      // runtime/turn-drain has an open gate decision in createValidRepo()
      map.items[0].dialogue = 'aligned';
      writeJson(mapPath, map);
      assert.throws(
        () => checkDesignMap(root),
        /item\(runtime\/turn-drain\)\.dialogue: cannot be "aligned" while open gate/,
      );

      // Marking it needed passes and surfaces warning in CLI + viewer briefs
      map.items[0].dialogue = 'needed';
      map.items[1].dialogue = 'aligned';
      writeJson(mapPath, map);
      assert.equal(checkDesignMap(root).mechanisms, 1);

      const brief = renderBrief('runtime/turn-drain', { root, format: 'agent' });
      assert.match(brief, /- \*\*대담 상태:\*\* 대담 필요 \(`needed`\)/);
      assert.match(brief, /- \*\*코드 상태:\*\* 겉핥기 \(`shallow`\)/);
      assert.match(brief, /> \*\*대담 필요:\*\*/);

      const alignedBrief = renderBrief('boundaries/strict-check', { root, format: 'agent' });
      assert.match(alignedBrief, /- \*\*대담 상태:\*\* 대담 완료 \(`aligned`\)/);
      assert.doesNotMatch(alignedBrief, /> \*\*대담 필요:\*\*/);

      // Invalid dialogue value rejected
      map.items[1].dialogue = 'draft';
      writeJson(mapPath, map);
      assert.throws(() => checkDesignMap(root), /dialogue: must be one of needed, aligned/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('release milestones', () => {
  const first = { id: 'first-release', label: '첫 출시', version: '0.0.1', note: '출시 전 | 검증' };
  const later = { id: 'later', label: '후속' };

  function fixture(t) {
    const root = createValidRepo();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, '.design-map/map.json');
    const map = JSON.parse(readFileSync(path, 'utf8'));
    const save = () => writeJson(path, map);
    const build = () => {
      execFileSync(process.execPath, [BIN_PATH, 'build', '--dir', root, '--write-doc']);
      assert.ok(checkDesignMap(root, { checkDoc: true }).docChecked);
      return {
        doc: readFileSync(join(root, 'docs/DESIGN-MAP.md'), 'utf8'),
        bundle: JSON.parse(readFileSync(join(root, '.design-map/dist/bundle.json'), 'utf8')),
      };
    };
    return { root, map, save, build };
  }

  it('preserves the v2 layout until a project opts in, then groups standalone versions', t => {
    const { root, map, save, build } = fixture(t);
    const legacy = build();
    assert.doesNotMatch(legacy.doc, /Milestone/);
    assert.ok(legacy.doc.includes('| ID | Tier | Dialogue | Code Status | Title | Focus |'));
    assert.ok(!('milestones' in legacy.bundle));
    assert.doesNotMatch(renderBrief(map.items[0].id, { root }), /마일스톤/);

    for (const item of map.items) item.milestone = '0.1.0-rc.1';
    save();
    const { doc, bundle } = build();
    assert.deepEqual(bundle.milestones, [{ id: '0.1.0-rc.1', label: '0.1.0-rc.1' }]);
    assert.ok(doc.includes('| 0.1.0-rc.1 | 1 / 2 | 1 |'));
    assert.match(renderBrief(map.items[0].id, { root }), /마일스톤.*0\.1\.0-rc\.1/);
  });

  it('keeps declared order and empty releases, counts verified cards and labels briefs', t => {
    const { root, map, save, build } = fixture(t);
    map.project.issue_language = 'en';
    map.milestones = [first, later, { id: 'rolling', label: '상시' }];
    map.items[0].milestone = 'rolling';
    map.items[1].en_title = 'Check boundaries';
    map.items[1].milestone = first.id;
    save();
    const { doc, bundle } = build();
    assert.deepEqual(bundle.milestones, map.milestones);
    assert.equal(bundle.items[1].milestone, first.id);
    assert.ok(doc.includes('| 0.0.1 · 첫 출시 | 1 / 1 | 0 | 출시 전 \\| 검증 |\n| 후속 | 0 / 0 | 0 |'));
    assert.ok(doc.includes('| 상시 | 0 / 1 | 1 |'));
    assert.equal(doc.match(/\| Milestone \|/g).length, 3);
    assert.match(doc, /boundaries\/strict-check.*0\.0\.1 · 첫 출시/);
    assert.match(doc, /runtime\/turn-drain.*\| 상시 \|/);
    for (const format of ['issue', 'agent']) {
      assert.match(renderBrief(map.items[1].id, { root, format }), /마일스톤.*0\.0\.1 · 첫 출시/);
    }
  });

  it('requires every card to reference a declared milestone, including newly initialized projects', t => {
    const root = makeTempRepo();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    initDesignMap(root, { name: 'Demo', repo: 'org/demo' });
    const path = join(root, '.design-map/map.json');
    const map = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(map.items[0].milestone, map.milestones[0].id);
    assert.equal(checkDesignMap(root).mechanisms, 1);
    delete map.items[0].milestone;
    writeJson(path, map);
    assert.throws(() => checkDesignMap(root), /bootstrap-guard\)\.milestone: required/);
    delete map.milestones;
    writeJson(path, map);
    assert.throws(() => checkDesignMap(root), /milestones: required by policy/);
  });

  it('rejects broken declarations, unknown IDs and invalid standalone versions', t => {
    const { root, map, save } = fixture(t);
    function reject(pattern) {
      save();
      assert.throws(() => checkDesignMap(root), pattern);
    }
    for (const item of map.items) item.milestone = first.id;
    for (const value of [null, {}, [null], [first, first], [{ id: '' }], [{ ...first, label: ' ' }],
      [{ ...first, note: 1 }], [{ ...first, version: false }], [{ ...first, github_milestone: '' }],
      [{ ...first, unexpected: 'key' }]]) {
      map.milestones = value;
      reject(/map\.json\.milestones/);
    }
    for (const milestones of [[], [first]]) {
      map.milestones = milestones;
      map.items[0].milestone = '0.0.1';
      reject(/unknown milestone/);
    }
    delete map.milestones;
    delete map.items[1].milestone;
    for (const value of [null, 1, '', 'first-release', '0.0.1 ', '1.2.3..', '1.2.3-', '01.2.3', '1.2.3-rc.01']) {
      map.items[0].milestone = value;
      reject(/\.milestone/);
    }
    delete map.items[0].milestone;
    map.project.issue_language = 'english';
    reject(/issue_language/);
    map.project.issue_language = 'en';
    for (const value of [1, '한글 제목', ' ', 'two\nlines']) {
      map.items[1].en_title = value;
      reject(/en_title/);
    }
  });
});

describe('design-map issue open', () => {
  it('blocks needed items, creates and links once on aligned items, and stays idempotent', () => {
    const root = createValidRepo();
    try {
      // runtime/turn-drain has an open gate -> blocked
      assert.throws(
        () => openIssue('runtime/turn-drain', { root }),
        /dialogue is still needed/,
      );

      // boundaries/strict-check is aligned with no issue yet -> dry-run works
      const dry = openIssue('boundaries/strict-check', { root, dryRun: true });
      assert.equal(dry.status, 'dry_run');
      assert.match(dry.title, /\[Boundaries · P1\]/);

      // Mock gh issue create -> links #77 into map.json and syncs doc
      buildSite(root, { outDir: 'dist', writeDoc: true });
      let calls = 0;
      const created = openIssue('boundaries/strict-check', {
        root,
        runGh: ({ repo, title, body }) => {
          calls++;
          assert.equal(repo, 'org/demo-app');
          assert.match(title, /\[Boundaries · P1\]/);
          assert.match(body, /## Done when/);
          return 'https://github.com/org/demo-app/issues/77\n';
        },
      });
      assert.equal(created.status, 'created');
      assert.equal(created.issue, 77);
      assert.equal(created.docSynced, true);
      assert.equal(calls, 1);

      const savedMap = JSON.parse(readFileSync(join(root, '.design-map/map.json'), 'utf8'));
      assert.deepEqual(savedMap.items[1].issues, [77]);
      assert.equal(checkDesignMap(root, { checkDoc: true }).docChecked, true);

      // Second call is idempotent and does not invoke gh again
      const again = openIssue('boundaries/strict-check', {
        root,
        runGh: () => {
          throw new Error('should not call gh twice');
        },
      });
      assert.equal(again.status, 'existing');
      assert.deepEqual(again.issues, [77]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('design-map brief', () => {
  it('renders list summary and anti-shallow --agent / --issue briefs with inlined evidence', () => {
    const root = createValidRepo();
    try {
      const summary = listSummary(root);
      assert.match(summary, /\[Demo App\] 총 2건/);
      assert.match(summary, /runtime\/turn-drain/);

      const agentBrief = renderBrief('runtime/turn-drain', { root, format: 'agent' });
      assert.match(agentBrief, /## 코딩 전 필수 관문 \(Pre-Code Gate\)/);
      assert.match(agentBrief, /## 겉핥기 판정 기준 \(Not Enough/);
      assert.match(agentBrief, /## 필독 원본 레퍼런스/);
      assert.match(agentBrief, /Turn loop drains pending tool calls before finalizing/);
      assert.match(agentBrief, /## 연결된 설계 결정/);
      assert.match(agentBrief, /취소 대기 타임아웃 기준 확정 필요/);
      assert.match(agentBrief, /## Done when/);
      assert.match(agentBrief, /- \[ \] 배치 도구 완료 전 조기 종료를 차단한다 \(test\)/);

      const issueBrief = renderBrief('runtime/turn-drain', { root, format: 'issue' });
      assert.doesNotMatch(issueBrief, /Pre-Code Gate/);
      assert.match(issueBrief, /Turn loop drains pending tool calls before finalizing/);
      assert.match(issueBrief, /## Done when/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('design-map build & CLI', () => {
  it('builds static 2-tab viewer index.html + bundle.json without search box or legacy coupling', () => {
    const root = createValidRepo();
    try {
      const res = buildSite(root, { outDir: 'site', writeDoc: true });
      assert.equal(res.itemCount, 2);
      assert.equal(res.decisionCount, 2);

      const html = readFileSync(join(root, 'site/index.html'), 'utf8');
      const bundle = JSON.parse(readFileSync(join(root, 'site/bundle.json'), 'utf8'));

      assert.match(html, /설계 지도/);
      assert.match(html, /결정 피드/);
      assert.match(html, /에이전트 지시 복사/);
      assert.match(html, /이슈 본문 복사/);
      assert.match(html, /연결된 내 결정/);
      assert.doesNotMatch(html, /type="search"/i);
      assert.doesNotMatch(html, /talk\.json/);
      assert.doesNotMatch(html, /live-design\.json/);

      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch, 'index.html must contain an inline script');
      assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));

      assert.equal(bundle.project.id, 'demo-app');
      assert.equal(bundle.items[0].evidence_details.length, 1);
      assert.equal(bundle.items[0].evidence_details[0].id, 'ev-loop');
      assert.equal(bundle.items[0].linked_decisions.length, 2);
      assert.equal(bundle.decisions.length, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('executes CLI end-to-end (--help, init, check, brief, build)', () => {
    const helpOut = execFileSync(process.execPath, [BIN_PATH, '--help'], { encoding: 'utf8' });
    assert.match(helpOut, /design-map v/);
    assert.match(helpOut, /Commands:/);

    const root = makeTempRepo();
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src/main.js'), 'console.log(1);\n', 'utf8');

      execFileSync(process.execPath, [BIN_PATH, 'init', '--dir', root, '--name', 'CLI Demo'], {
        encoding: 'utf8',
      });
      const checkOut = execFileSync(process.execPath, [BIN_PATH, 'check', '--dir', root], {
        encoding: 'utf8',
      });
      assert.match(checkOut, /\[CLI Demo\] OK/);

      const briefOut = execFileSync(
        process.execPath,
        [BIN_PATH, 'brief', 'core/bootstrap-guard', '--dir', root, '--agent'],
        { encoding: 'utf8' },
      );
      assert.match(briefOut, /Pre-Code Gate/);

      const dryIssueOut = execFileSync(
        process.execPath,
        [BIN_PATH, 'issue', 'open', 'core/bootstrap-guard', '--dir', root, '--dry-run'],
        { encoding: 'utf8' },
      );
      assert.match(dryIssueOut, /Title: feat\(core\): bootstrap-guard/);
      assert.match(dryIssueOut, /마일스톤.*first-release/);

      execFileSync(
        process.execPath,
        [BIN_PATH, 'build', '--dir', root, '--out', 'dist', '--write-doc'],
        { encoding: 'utf8' },
      );
      const docCheckOut = execFileSync(
        process.execPath,
        [BIN_PATH, 'check', '--dir', root, '--check-doc'],
        { encoding: 'utf8' },
      );
      assert.match(docCheckOut, /doc synced/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
