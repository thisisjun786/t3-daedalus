import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkLoadedDesignMap } from './check.mjs';
import { formatBrief } from './brief.mjs';
import { renderDesignMapDoc } from './build.mjs';
import {
  DESIGN_MAP_DIR,
  DesignMapError,
  effectiveDialogue,
  loadDesignMap,
  writeFileAtomic,
} from './schema.mjs';

function defaultRunGh({ repo, title, body, milestone, milestoneCandidates, cwd }) {
  if (milestoneCandidates) {
    const open = execFileSync('gh', [
      'api', `repos/${repo}/milestones?state=open&per_page=100`, '--paginate', '--jq', '.[].title',
    ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split(/\r?\n/);
    milestone = milestoneCandidates.find(name => open.includes(name));
  }
  const args = ['issue', 'create', '--repo', repo, '--title', title, '--body-file', '-'];
  if (milestone) args.push('--milestone', milestone);
  const output = execFileSync('gh', args, {
    cwd,
    input: body,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  return { output, milestone };
}

function resolveIssueTitle(item, engine, language, title) {
  const english = language === 'en';
  if (language !== 'ko') title ??= item.en_title;
  if (title === undefined) {
    if (!english) return `[${engine?.name ?? item.engine} · ${item.tier}] ${item.title}`;
    return `feat(${item.engine}): ${item.id.split('/')[1]}`;
  }
  if (typeof title !== 'string' || !title.trim() || /[\r\n]/.test(title) ||
      (english && /\p{Script=Hangul}/u.test(title))) {
    throw new DesignMapError(english ? 'Expected a single English issue title' : 'Expected a single issue title');
  }
  return title;
}

export function openIssue(
  id,
  {
    root = process.cwd(),
    dryRun = false,
    docPath = 'docs/DESIGN-MAP.md',
    title: explicitTitle,
    milestone: explicitMilestone,
    defaultIssueLanguage,
    runGh = defaultRunGh,
  } = {},
) {
  if (!id) {
    throw new DesignMapError('Item ID is required. Usage: design-map issue open <id>', {
      code: 'MISSING_ID',
    });
  }

  const loaded = loadDesignMap(root);
  const { map, decisions, evidence } = loaded;
  const entries = decisions.entries ?? [];
  const item = map.items.find((x) => x.id === id);
  if (!item) {
    throw new DesignMapError(`Unknown design map item: ${id}`, { code: 'UNKNOWN_ITEM' });
  }

  if (effectiveDialogue(item, entries) === 'needed') {
    throw new DesignMapError(
      `Cannot open issue for "${id}": dialogue is still needed (finish owner dialogue / resolve open gates first).`,
      { code: 'DIALOGUE_NEEDED' },
    );
  }

  const repo = item.target_repo || map.project.repo;
  if (Array.isArray(item.issues) && item.issues.length > 0) {
    return {
      status: 'existing',
      id,
      repo,
      issues: [...item.issues],
      urls: item.issues.map((n) => `https://github.com/${repo}/issues/${n}`),
    };
  }

  if (map.milestones !== undefined || map.policy?.require_milestone || item.milestone !== undefined ||
      map.project.issue_language !== undefined || item.en_title !== undefined) {
    checkLoadedDesignMap(loaded);
  }
  const engine = map.engines.find((e) => e.id === item.engine);
  const language = map.project.issue_language ?? defaultIssueLanguage;
  const title = resolveIssueTitle(item, engine, language, explicitTitle);
  const release = map.milestones?.find(m => m.id === item.milestone);
  const milestone = explicitMilestone ?? release?.github_milestone;
  if (milestone !== undefined && (typeof milestone !== 'string' || !milestone.trim() || /[\r\n]/.test(milestone))) {
    throw new DesignMapError('Expected a GitHub milestone title');
  }
  const body = formatBrief(item, {
    engine,
    evidenceMap: evidence,
    decisionsEntries: entries,
    milestones: map.milestones,
    format: 'issue',
  });

  if (dryRun) {
    return {
      status: 'dry_run', id, repo, title, body,
      ...(milestone ? { milestone } : item.milestone && { milestoneRef: item.milestone }),
    };
  }

  const milestoneCandidates = !milestone && item.milestone
    ? [release?.version, release?.label, item.milestone].filter(Boolean)
    : undefined;
  let created;
  try {
    created = runGh({ repo, title, body, cwd: loaded.root, milestone, milestoneCandidates });
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim() : err instanceof Error ? err.message : String(err);
    throw new DesignMapError(`Failed to create GitHub issue via gh: ${detail}`, {
      code: 'GH_FAILED',
    });
  }

  const rawOut = created?.output ?? created;
  const urlMatch = String(rawOut).match(/https:\/\/[^\s]+\/issues\/(\d+)\b/);
  if (!urlMatch) {
    throw new DesignMapError(`Unexpected gh issue create output (missing issue URL): ${rawOut}`, {
      code: 'GH_PARSE_FAILED',
    });
  }

  const url = urlMatch[0];
  const issueNumber = Number(urlMatch[1]);
  item.issues = [...(item.issues ?? []), issueNumber];

  const mapPath = resolve(loaded.root, DESIGN_MAP_DIR, 'map.json');
  writeFileAtomic(mapPath, `${JSON.stringify(map, null, 2)}\n`);

  const resolvedDocPath = resolve(loaded.root, docPath);
  let docSynced = false;
  if (existsSync(resolvedDocPath)) {
    writeFileAtomic(resolvedDocPath, renderDesignMapDoc(loaded));
    docSynced = true;
  }

  return {
    status: 'created',
    id,
    repo,
    issue: issueNumber,
    url,
    ...((milestone || milestoneCandidates) && { milestone: created?.milestone ?? milestone ?? null }),
    docSynced,
  };
}
