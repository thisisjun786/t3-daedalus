import {
  DIALOGUE_LABEL,
  DesignMapError,
  KIND_LABEL,
  STATUSES,
  STATUS_LABEL,
  TIER_LABEL,
  collectLinkedDecisions,
  effectiveDialogue,
  loadDesignMap,
  milestoneLabel,
} from './schema.mjs';

export function formatBrief(item, { engine, milestones = [], evidenceMap = new Map(), decisionsEntries = [], format = 'issue' }) {
  const engineName = engine?.name ?? item.engine;
  const milestone = milestones.find(m => m.id === item.milestone);
  let release = item.milestone;
  if (milestone) {
    release = milestoneLabel(milestone);
    if (milestone.id !== milestone.label) release += ` (\`${milestone.id}\`)`;
    if (milestone.note) release += ` — ${milestone.note}`;
  }
  const linked = collectLinkedDecisions(item, decisionsEntries);
  const dialogue = effectiveDialogue(item, decisionsEntries);

  const lines = [
    `# [${engineName} · ${item.tier}] ${item.title}`,
    '',
    `- **ID:** \`${item.id}\` (${KIND_LABEL[item.kind] ?? item.kind})`,
    `- **대담 상태:** ${DIALOGUE_LABEL[dialogue] ?? dialogue} (\`${dialogue}\`)`,
    `- **코드 상태:** ${STATUS_LABEL[item.status] ?? item.status} (\`${item.status}\`)`,
    `- **우선순위:** ${TIER_LABEL[item.tier] ?? item.tier}`,
    ...(release ? [`- **마일스톤:** ${release}`] : []),
    `- **대상 저장소:** \`${item.target_repo}\``,
    `- **관련 ADR:** ${item.adrs.length ? item.adrs.map((n) => `ADR ${n}`).join(', ') : '-'}`,
    `- **외부 레퍼런스:** ${item.refs.length ? item.refs.join(', ') : '-'}`,
    `- **연결 이슈:** ${item.issues.length ? item.issues.map((n) => `#${n}`).join(', ') : '없음 (신규 발행 필요)'}`,
  ];

  if (item.proof) {
    lines.push(`- **검증 커밋:** \`${item.proof.commit}\` (${item.proof.checked_at}) — ${item.proof.evidence}`);
  }

  if (dialogue === 'needed') {
    lines.push(
      '',
      '> [!WARNING]',
      '> **대담 필요:** 이 항목은 아직 소유자와 합의되지 않은 결정(또는 열린 확인 게이트)이 남아 있습니다. 코드 구현 전에 소유자와 대담을 먼저 끝내세요.',
    );
  }

  lines.push('', '## 장면 (Why)', '', item.scene);

  if (item.current_gap) {
    lines.push('', '## 현재 갭', '', item.current_gap);
  }

  lines.push(
    '',
    '## 반드시 살릴 핵심 (Must Keep)',
    '',
    ...item.must_keep.map((x) => `- ${x}`),
    '',
    '## 겉핥기 판정 기준 (Not Enough — 하나라도 해당되면 실패)',
    '',
    ...item.not_enough.map((x) => `- ❌ ${x}`),
    '',
    '## 작업 범위 (Scope)',
    '',
    `- **살아있는 코드 (여기만 수정):** ${item.live_paths.map((p) => `\`${p}\``).join(', ')}`,
    `- **무시할 구코드·문서 (기준 삼지 말 것):** ${item.ignore_paths.length ? item.ignore_paths.map((p) => `\`${p}\``).join(', ') : '없음'}`,
  );

  if (linked.length) {
    lines.push('', '## 연결된 설계 결정', '');
    for (const d of linked) {
      const prefix = `${d.kind === 'gate' ? '[확인 필요] ' : ''}${d.date ? `[${d.date}] ` : ''}`;
      lines.push(`- **${prefix}${d.name}:** ${d.line}`);
    }
  }

  if (item.evidence.length) {
    lines.push(
      '',
      '## 필독 원본 레퍼런스 (코드 대조 근거)',
      '',
      '구현 전 아래 원본 코드와 대조 결과를 반드시 읽고 1:1 매핑 설계를 먼저 제시하라.',
      '',
    );
    for (const eid of item.evidence) {
      const ev = evidenceMap.get(eid);
      if (!ev) {
        throw new DesignMapError(`Missing evidence file for ${item.id}: ${eid}`, {
          code: 'MISSING_EVIDENCE',
        });
      }
      lines.push(`### \`${eid}\` (${ev.ref} · ${ev.kind} · ${ev.date})`);
      lines.push(`- **확인된 동작:** ${ev.finding}`);
      if (ev.takeaway) lines.push(`- **배울 점:** ${ev.takeaway}`);
      if (ev.avoid) lines.push(`- **피할 점:** ${ev.avoid}`);
      if (ev.question) lines.push(`- **주의 질문:** ${ev.question}`);
      if (ev.limit) lines.push(`- **한계:** ${ev.limit}`);
      if (ev.url) lines.push(`- **원본 코드:** ${ev.url}`);
      lines.push('');
    }
  }

  if (format === 'agent') {
    lines.push(
      '',
      '## 코딩 전 필수 관문 (Pre-Code Gate)',
      '',
      '1. 코드를 쓰기 전에, 위 근거·ADR의 각 메커니즘이 `살아있는 코드`의 어느 타입·함수·아웃렛에 1:1 대응하는지 표로 먼저 정리하라.',
      '2. `겉핥기 판정 기준 (Not Enough)`의 모든 항목을 어떻게 구조적으로 피하는지 한 줄씩 답하라.',
      '3. 아래 `Done when`의 각 `(test)` 항목을 먼저 실패하는 테스트(red)로 세운 뒤 구현하라.',
    );
  }

  lines.push('', '## Done when', '', ...item.done_when.map((x) => `- [ ] ${x}`), '');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

export function renderBrief(id, { root = process.cwd(), format = 'issue' } = {}) {
  if (!id) {
    throw new DesignMapError('Item ID is required. Run `design-map brief --list` to see IDs.', {
      code: 'MISSING_ID',
    });
  }
  const { map, decisions, evidence } = loadDesignMap(root);
  const item = map.items.find((x) => x.id === id);
  if (!item) {
    throw new DesignMapError(`Unknown design map item: ${id}`, { code: 'UNKNOWN_ITEM' });
  }
  const engine = map.engines.find((e) => e.id === item.engine);
  return formatBrief(item, {
    engine,
    milestones: map.milestones,
    evidenceMap: evidence,
    decisionsEntries: decisions.entries ?? [],
    format,
  });
}

export function listSummary(root = process.cwd()) {
  const { map, decisions } = loadDesignMap(root);
  const entries = decisions.entries ?? [];
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  let dialogueNeeded = 0;
  for (const item of map.items) {
    if (item.status in counts) counts[item.status]++;
    if (effectiveDialogue(item, entries) === 'needed') dialogueNeeded++;
  }
  const mechanisms = map.items.filter((x) => x.kind === 'mechanism').length;
  const pillars = map.items.filter((x) => x.kind === 'pillar').length;
  const rows = map.items.map((x) => {
    const dlg = effectiveDialogue(x, entries);
    return `${x.tier} | ${dlg.padEnd(7)} | ${x.status.padEnd(11)} | ${x.kind.padEnd(9)} | ${x.id.padEnd(32)} | ${x.title}`;
  });
  return [
    `[${map.project.name}] 총 ${map.items.length}건 (모듈 ${mechanisms} · 횡단 원칙 ${pillars}) · 대담 필요 ${dialogueNeeded} · 겉핥기 ${counts.shallow} · 구현 중 ${counts.in_progress} · 구현 전 ${counts.planned} · 검증됨 ${counts.verified}`,
    ...rows,
  ].join('\n');
}
