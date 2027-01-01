import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkLoadedDesignMap } from './check.mjs';
import { isValidProjectId } from './projects.mjs';
import { DesignMapError, loadDesignMap, readJsonFile, writeFileAtomic } from './schema.mjs';

export function authorizeDraft(dataDir, authorization) {
  const path = join(dataDir, 'draft-token.sha256');
  const expected = existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
  if (!/^[a-f0-9]{64}$/i.test(expected)) return 403;
  const token = /^Bearer (\S+)$/i.exec(authorization ?? '')?.[1];
  if (!token || !timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(expected, 'hex'))) {
    return 401;
  }
  return 200;
}

function draftFile(dataDir, id) {
  if (!isValidProjectId(id)) throw new DesignMapError('Invalid project id');
  return join(dataDir, 'drafts', id, 'draft.json');
}

function sameProject(main, draft) {
  return main.map.project.id === draft.map?.project?.id &&
    main.map.project.repo === draft.map?.project?.repo;
}

// Match both documents instead of expiring a live discussion on unrelated commits.
// This also works with read-only snapshots and images without the git executable.
function confirmed(main, draft) {
  return isDeepStrictEqual(main.map, draft.map) && isDeepStrictEqual(main.decisions, draft.decisions);
}

function metadata({ baseCommit, updatedAt }) {
  return { baseCommit, updatedAt };
}

export function loadProject(dataDir, project, viewMain = false) {
  const main = loadDesignMap(project.dir);
  const file = draftFile(dataDir, project.id);
  if (!existsSync(file)) return main;

  const draft = readJsonFile(file, 'draft.json');
  if (!sameProject(main, draft)) return main;
  // Keep pre-migration work on disk, but do not let it hide the release plan.
  if (main.map.milestones && !draft.map.milestones) {
    return { ...main, draft: { ...metadata(draft), needsMilestones: true } };
  }
  if (confirmed(main, draft)) {
    rmSync(file, { force: true });
    return main;
  }
  return {
    ...main,
    map: viewMain ? main.map : draft.map,
    decisions: viewMain ? main.decisions : draft.decisions,
    draft: metadata(draft),
  };
}

export function clearDraft(dataDir, project) {
  rmSync(draftFile(dataDir, project.id), { force: true });
}

export function saveDraft(dataDir, project, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !['map', 'decisions', 'baseCommit', 'note'].includes(key))) {
    throw new DesignMapError('Expected map, decisions and optional baseCommit, note');
  }
  const { map, decisions, baseCommit = null, note } = body;
  if (baseCommit !== null && (typeof baseCommit !== 'string' || !/^[0-9a-f]{7,40}$/i.test(baseCommit))) {
    throw new DesignMapError('Expected a commit SHA');
  }
  if (note !== undefined && (typeof note !== 'string' || note.length > 500)) {
    throw new DesignMapError('Expected a note up to 500 characters');
  }

  const main = loadDesignMap(project.dir);
  if (!sameProject(main, body)) throw new DesignMapError('Draft project does not match this repository');
  if (main.map.milestones && map.milestones === undefined) {
    throw new DesignMapError('This project requires milestones. Update the draft from the current map.');
  }
  // Scenarios live in the repository, so a draft that renames a card must not be rejected over them.
  checkLoadedDesignMap({ ...main, map, decisions, qa: null });
  if (confirmed(main, body)) {
    clearDraft(dataDir, project);
    return null;
  }
  const draft = { map, decisions, baseCommit, note, updatedAt: new Date().toISOString() };
  writeFileAtomic(draftFile(dataDir, project.id), JSON.stringify(draft) + '\n');
  return metadata(draft);
}
