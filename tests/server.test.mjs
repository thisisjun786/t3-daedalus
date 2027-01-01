import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { addProject, listProjects, loadRegistry, removeProject } from '../src/projects.mjs';
import { DEFAULT_POLICY, DesignMapError } from '../src/schema.mjs';
import { startServer } from '../src/server.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN_PATH = fileURLToPath(new URL('../bin/design-map.mjs', import.meta.url));
const UI_PATH = fileURLToPath(new URL('../src/ui.html', import.meta.url));
const INSTALL_SCRIPT_PATH = fileURLToPath(new URL('../deploy/install-core.sh', import.meta.url));

function makeTempDir(prefix = 'design-map-hub-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeJson(filePath, data) {
  mkdirSync(resolve(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function createProjectRepo(root, { id, name, repo, withShallow = false }) {
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src/index.mjs'), 'export const ok = true;\n', 'utf8');

  writeJson(join(root, '.design-map/evidence/ev-core.json'), {
    ref: 'ref-core',
    kind: 'code-audit',
    date: '2026-04-10',
    finding: 'Core boundary validates inputs once before invoking domain logic.',
    question: 'Are error codes stable across versions?',
    limit: 'Covers single-node execution only.',
    url: 'https://example.org/ref-core/blob/main/src/index.mjs',
  });

  const items = [
    {
      id: 'core/boundary-check',
      kind: 'mechanism',
      tier: 'P0',
      engine: 'core',
      title: '경계 입력 검증',
      refs: ['ref-core'],
      adrs: ['0001'],
      status: 'verified',
      scene: '외부 입력은 경계에서 한 번만 파싱하고 내부 로직은 도메인 타입을 신뢰한다.',
      must_keep: [
        '잘못된 외부 입력은 경계에서 명시적 오류 코드로 거부한다',
        '내부 비즈니스 함수는 중복 null 방어 없이 순수하게 유지한다',
      ],
      not_enough: [
        '내부 함수마다 임시 방어 분기를 흩뿌림',
        '검증 실패 원인을 일반 문자열 하나로 뭉개서 반환',
      ],
      evidence: ['ev-core'],
      target_repo: repo,
      live_paths: ['src/index.mjs'],
      ignore_paths: [],
      done_when: [
        '잘못된 입력에 400과 구체적 오류를 반환한다 (test)',
        '유효한 입력이 내부 로직에 전달된다 (test)',
      ],
      issues: [],
      proof: {
        commit: 'abc1234',
        checked_at: '2026-04-10',
        evidence: 'npm test passed',
      },
    },
  ];

  if (withShallow) {
    items.push({
      id: 'core/retry-guard',
      kind: 'mechanism',
      tier: 'P0',
      engine: 'core',
      title: '재시도 멱등성 보장',
      refs: [],
      adrs: [],
      status: 'shallow',
      scene: '중복 요청이 들어와도 같은 최종 상태로 수렴하도록 멱등 키를 강제한다.',
      must_keep: [
        '같은 요청 키를 두 번 실행해도 중복 레코드를 만들지 않는다',
        '중단 후 재실행 시 이전 중간 상태를 복구한다',
      ],
      not_enough: [
        '단순 재시도 루프만 넣고 중복 방지 키를 생략',
        '실패 경로 테스트 없이 해피 패스만 확인',
      ],
      current_gap: '재시도 시 임시 파일 정리와 원자적 교체가 아직 연결되지 않았다.',
      evidence: [],
      target_repo: repo,
      live_paths: ['src/index.mjs'],
      ignore_paths: [],
      done_when: [
        '같은 키로 2회 호출 시 레코드 수가 1로 유지된다 (test)',
        '중단 후 재실행이 정상 수렴한다 (test)',
      ],
      issues: [7],
    });
  }

  writeJson(join(root, '.design-map/map.json'), {
    version: 2,
    project: {
      id,
      name,
      repo,
      workspace: 'npm',
    },
    policy: { ...DEFAULT_POLICY },
    engines: [
      {
        id: 'core',
        group: 'module',
        name: 'Core',
        alias: '핵심 엔진',
        role: 'Owns domain boundaries and state transitions.',
        live_paths: ['src'],
        ignore_paths: [],
      },
    ],
    items,
  });

  writeJson(join(root, '.design-map/decisions.json'), {
    version: 1,
    entries: withShallow
      ? [
          {
            id: 'gate-retry-ttl',
            kind: 'gate',
            date: '2026-04-11',
            title: '멱등 키 보관 기간 확정 필요',
            now: '멱등 키를 24시간 보관할지 7일 보관할지 결정해야 한다.',
            item_ids: ['core/retry-guard'],
          },
        ]
      : [
          {
            id: 'decided-zero-dep',
            kind: 'decided',
            date: '2026-04-09',
            title: '무의존성 HTTP 서버 유지',
            now: '외부 프레임워크 없이 Node 표준 http 모듈로만 서빙한다.',
            item_ids: ['core/boundary-check'],
          },
        ],
  });

  return root;
}

describe('multi-project registry & CLI', () => {
  it('supports project add, idempotent upsert, list, remove, and creates dialogues/<id>', () => {
    const tmp = makeTempDir();
    try {
      const dataDir = join(tmp, 'data');
      const alphaDir = createProjectRepo(join(tmp, 'repos/alpha'), {
        id: 'alpha-app',
        name: 'Alpha App',
        repo: 'org/alpha-app',
        withShallow: true,
      });
      const betaDir = createProjectRepo(join(tmp, 'repos/beta'), {
        id: 'beta-app',
        name: 'Beta App',
        repo: 'org/beta-app',
        withShallow: false,
      });

      // Empty registry initially
      assert.deepEqual(loadRegistry(dataDir), { version: 1, projects: [] });

      // CLI project add auto-fills id/name/repo from map.json and creates dialogues/<id>
      const addAlphaOut = execFileSync(
        process.execPath,
        [BIN_PATH, 'project', 'add', alphaDir, '--data', dataDir],
        { encoding: 'utf8' },
      );
      assert.match(addAlphaOut, /Added project "alpha-app"/);
      const alphaDialogueDir = join(dataDir, 'dialogues', 'alpha-app');
      assert.ok(existsSync(alphaDialogueDir));
      assert.ok(statSync(alphaDialogueDir).isDirectory());

      // Drop a private dialogue file to verify remove does not delete local private dialogues
      const privateNote = join(alphaDialogueDir, '2026-04-11.md');
      writeFileSync(privateNote, '# Private notes\n', 'utf8');

      // Idempotent upsert with custom name keeps single entry
      const upsertOut = execFileSync(
        process.execPath,
        [BIN_PATH, 'project', 'add', alphaDir, '--data', dataDir, '--name', 'Alpha Renamed'],
        { encoding: 'utf8' },
      );
      assert.match(upsertOut, /Updated project "alpha-app"/);
      assert.equal(listProjects(dataDir).length, 1);
      assert.equal(listProjects(dataDir)[0].name, 'Alpha Renamed');

      // Add second project with custom --id
      execFileSync(
        process.execPath,
        [BIN_PATH, 'project', 'add', betaDir, '--data', dataDir, '--id', 'beta-custom'],
        { encoding: 'utf8' },
      );

      // CLI project list shows both
      const listOut = execFileSync(
        process.execPath,
        [BIN_PATH, 'project', 'list', '--data', dataDir],
        { encoding: 'utf8' },
      );
      assert.match(listOut, /alpha-app\tAlpha Renamed\torg\/alpha-app/);
      assert.match(listOut, /beta-custom\tBeta App\torg\/beta-app/);

      // Rejects invalid project ID
      assert.throws(
        () => addProject({ dataDir, dir: betaDir, id: '../bad' }),
        (err) => err instanceof DesignMapError && err.code === 'INVALID_PROJECT_ID',
      );

      // CLI project remove removes from registry but preserves local dialogues
      const removeOut = execFileSync(
        process.execPath,
        [BIN_PATH, 'project', 'remove', 'alpha-app', '--data', dataDir],
        { encoding: 'utf8' },
      );
      assert.match(removeOut, /Removed project "alpha-app"/);
      assert.equal(listProjects(dataDir).length, 1);
      assert.equal(listProjects(dataDir)[0].id, 'beta-custom');
      assert.ok(existsSync(privateNote), 'local private dialogues must not be deleted on remove');

      // Removing missing project fails cleanly
      assert.throws(
        () => removeProject({ dataDir, id: 'alpha-app' }),
        (err) => err instanceof DesignMapError && err.code === 'PROJECT_NOT_FOUND',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('multi-project HTTP hub server', () => {
  it('serves health, project counts, live bundles, UI html, and handles errors gracefully', async () => {
    const tmp = makeTempDir();
    let running = null;
    try {
      const dataDir = join(tmp, 'data');
      const alphaDir = createProjectRepo(join(tmp, 'repos/alpha'), {
        id: 'alpha-app',
        name: 'Alpha App',
        repo: 'org/alpha-app',
        withShallow: true,
      });
      const betaDir = createProjectRepo(join(tmp, 'repos/beta'), {
        id: 'beta-app',
        name: 'Beta App',
        repo: 'org/beta-app',
        withShallow: false,
      });
      const brokenDir = createProjectRepo(join(tmp, 'repos/broken'), {
        id: 'broken-app',
        name: 'Broken App',
        repo: 'org/broken-app',
        withShallow: false,
      });

      addProject({ dataDir, dir: alphaDir });
      addProject({ dataDir, dir: betaDir });
      addProject({ dataDir, dir: brokenDir });

      // Remove broken-app's .design-map after registration to verify server resilience
      rmSync(join(brokenDir, '.design-map'), { recursive: true, force: true });

      running = await startServer({ dataDir, host: '127.0.0.1', port: 0 });
      assert.match(running.url, /^http:\/\/127\.0\.0\.1:\d+$/);

      // GET /api/health
      const healthRes = await fetch(`${running.url}/api/health`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('cache-control'), 'no-cache');
      assert.deepEqual(await healthRes.json(), { ok: true, projects: 3 });

      // GET /api/projects
      const projRes = await fetch(`${running.url}/api/projects`);
      assert.equal(projRes.status, 200);
      const projBody = await projRes.json();
      assert.equal(projBody.projects.length, 3);

      const alpha = projBody.projects.find((p) => p.id === 'alpha-app');
      assert.deepEqual(alpha, {
        id: 'alpha-app',
        name: 'Alpha App',
        repo: 'org/alpha-app',
        counts: {
          total: 2,
          dialogue_needed: 1,
          shallow: 1,
          in_progress: 0,
          planned: 0,
          verified: 1,
          gate: 1,
        },
      });
      assert.equal('dir' in alpha, false, 'API must not expose host dir path');
      assert.equal('dialogue_dir' in alpha, false, 'API must not expose host dialogue_dir path');

      const beta = projBody.projects.find((p) => p.id === 'beta-app');
      assert.deepEqual(beta, {
        id: 'beta-app',
        name: 'Beta App',
        repo: 'org/beta-app',
        counts: {
          total: 1,
          dialogue_needed: 0,
          shallow: 0,
          in_progress: 0,
          planned: 0,
          verified: 1,
          gate: 0,
        },
      });

      const broken = projBody.projects.find((p) => p.id === 'broken-app');
      assert.equal(broken.id, 'broken-app');
      assert.equal(typeof broken.error, 'string');
      assert.ok(broken.error.length > 0);

      // GET /api/projects/:id/bundle
      const bundleRes = await fetch(`${running.url}/api/projects/alpha-app/bundle`);
      assert.equal(bundleRes.status, 200);
      const bundle = await bundleRes.json();
      assert.equal(bundle.project.id, 'alpha-app');
      assert.equal(bundle.items.length, 2);
      assert.equal(bundle.items[0].evidence_details.length, 1);
      assert.equal(bundle.items[1].linked_decisions.length, 1);
      assert.equal(bundle.decisions.length, 1);

      // 404 on unknown project ID
      const notFoundRes = await fetch(`${running.url}/api/projects/unknown-proj/bundle`);
      assert.equal(notFoundRes.status, 404);

      // 400 on invalid project ID (uppercase, punctuation, traversal)
      const invalidUpperRes = await fetch(`${running.url}/api/projects/INVALID_ID/bundle`);
      assert.equal(invalidUpperRes.status, 400);
      const invalidTraversalRes = await fetch(`${running.url}/api/projects/..%2Fsecret/bundle`);
      assert.equal(invalidTraversalRes.status, 400);

      // GET / and GET /index.html serve src/ui.html with Cache-Control: no-cache
      for (const path of ['/', '/index.html']) {
        const htmlRes = await fetch(`${running.url}${path}`);
        assert.equal(htmlRes.status, 200);
        assert.match(htmlRes.headers.get('content-type') || '', /^text\/html/);
        assert.equal(htmlRes.headers.get('cache-control'), 'no-cache');
        const html = await htmlRes.text();
        assert.match(html, /설계 지도/);
        assert.match(html, /결정 피드/);
      }
    } finally {
      if (running) await running.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('starts via CLI `design-map serve` and exits cleanly on SIGTERM', async () => {
    const tmp = makeTempDir();
    const dataDir = join(tmp, 'data');
    let child = null;
    try {
      child = spawn(
        process.execPath,
        [BIN_PATH, 'serve', '--data', dataDir, '--host', '127.0.0.1', '--port', '0'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      const url = await new Promise((resolveUrl, rejectUrl) => {
        let out = '';
        let errOut = '';
        const timer = setTimeout(() => rejectUrl(new Error(`serve timed out: ${errOut}`)), 5000);
        child.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8');
          const m = out.match(/http:\/\/127\.0\.0\.1:\d+/);
          if (m) {
            clearTimeout(timer);
            resolveUrl(m[0]);
          }
        });
        child.stderr.on('data', (chunk) => {
          errOut += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectUrl(new Error(`serve exited early (${code}): ${errOut}`));
        });
      });

      const res = await fetch(`${url}/api/health`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, projects: 0 });

      const exitCode = await new Promise((resolveExit) => {
        child.once('exit', (code) => resolveExit(code));
        child.kill('SIGTERM');
      });
      assert.equal(exitCode, 0);
      child = null;
    } finally {
      if (child) child.kill('SIGKILL');
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('deployment script & UI syntax checks', () => {
  it('passes bash -n on deploy/install-core.sh', () => {
    assert.ok(existsSync(INSTALL_SCRIPT_PATH));
    execFileSync('bash', ['-n', INSTALL_SCRIPT_PATH], { encoding: 'utf8' });
  });

  it('parses src/ui.html inline script via vm.Script and preserves 2-tab clean UI', () => {
    const html = readFileSync(UI_PATH, 'utf8');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'src/ui.html must contain an inline script');
    assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));

    assert.match(html, /id="projects"/);
    assert.match(html, /\.\/api\/projects/);
    assert.match(html, /설계 지도/);
    assert.match(html, /결정 피드/);
    assert.doesNotMatch(html, /type="search"/i);
  });

  it('has hardened compose.yaml and Dockerfile ready for core', () => {
    const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
    const compose = readFileSync(join(REPO_ROOT, 'compose.yaml'), 'utf8');

    assert.match(dockerfile, /FROM node:22-slim/);
    assert.match(dockerfile, /USER node/);
    assert.match(dockerfile, /HEALTHCHECK/);
    assert.match(dockerfile, /\/api\/health/);

    assert.match(compose, /read_only:\s*true/);
    assert.match(compose, /cap_drop:\s*\[ALL\]/);
    assert.match(compose, /no-new-privileges:true/);
    assert.match(compose, /\/tmp/);
    assert.match(compose, /127\.0\.0\.1:\$\{PORT:-8796\}:8796/);
  });
});
