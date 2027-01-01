import { existsSync, mkdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  DESIGN_MAP_DIR,
  DesignMapError,
  readJsonFile,
  writeFileAtomic,
} from './schema.mjs';

export const REGISTRY_VERSION = 1;
export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function resolveDataDir(dataDir) {
  return resolve(dataDir || process.env.DESIGN_MAP_DATA || './data');
}

export function isValidProjectId(id) {
  return typeof id === 'string' && PROJECT_ID_RE.test(id);
}

function toProjectSlug(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function registryFilePath(dataDir) {
  return join(resolveDataDir(dataDir), 'projects.json');
}

function validateRegistryShape(raw, filePath) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DesignMapError(`Invalid projects registry in ${filePath}: expected object`, {
      code: 'INVALID_REGISTRY',
    });
  }
  if (raw.version !== REGISTRY_VERSION) {
    throw new DesignMapError(
      `Unsupported projects registry version ${String(raw.version)} in ${filePath} (expected ${REGISTRY_VERSION})`,
      { code: 'INVALID_REGISTRY' },
    );
  }
  if (!Array.isArray(raw.projects)) {
    throw new DesignMapError(`Invalid projects registry in ${filePath}: projects must be an array`, {
      code: 'INVALID_REGISTRY',
    });
  }
  return {
    version: REGISTRY_VERSION,
    projects: raw.projects.map((p) => ({
      id: p.id,
      name: p.name,
      repo: p.repo ?? '',
      dir: p.dir,
      dialogue_dir: p.dialogue_dir,
    })),
  };
}

export function loadRegistry(dataDir) {
  const filePath = registryFilePath(dataDir);
  if (!existsSync(filePath)) {
    return { version: REGISTRY_VERSION, projects: [] };
  }
  const raw = readJsonFile(filePath, 'projects.json');
  return validateRegistryShape(raw, filePath);
}

function saveRegistry(dataDir, registry) {
  const filePath = registryFilePath(dataDir);
  writeFileAtomic(filePath, `${JSON.stringify(registry, null, 2)}\n`);
  return filePath;
}

export function listProjects(dataDir) {
  return loadRegistry(dataDir).projects;
}

export function addProject({ dataDir, dir, id, name } = {}) {
  if (!dir || typeof dir !== 'string' || !dir.trim()) {
    throw new DesignMapError('Repository directory is required', { code: 'INVALID_ARGS' });
  }

  const resolvedDataDir = resolveDataDir(dataDir);
  const resolvedRepoDir = resolve(dir);
  const mapPath = join(resolvedRepoDir, DESIGN_MAP_DIR, 'map.json');
  const map = readJsonFile(mapPath, `${DESIGN_MAP_DIR}/map.json`);

  const projectMeta = map && typeof map.project === 'object' && map.project ? map.project : {};
  const projectId = id !== undefined && id !== null && id !== ''
    ? String(id).trim()
    : toProjectSlug(projectMeta.id || basename(resolvedRepoDir));

  if (!isValidProjectId(projectId)) {
    throw new DesignMapError(
      `Invalid project id "${projectId}": must match ${PROJECT_ID_RE}`,
      { code: 'INVALID_PROJECT_ID' },
    );
  }

  const projectName = (name !== undefined && name !== null && String(name).trim())
    || (typeof projectMeta.name === 'string' && projectMeta.name.trim())
    || projectId;
  const projectRepo = typeof projectMeta.repo === 'string' ? projectMeta.repo.trim() : '';
  const dialogueDir = join(resolvedDataDir, 'dialogues', projectId);

  mkdirSync(dialogueDir, { recursive: true });

  const registry = loadRegistry(resolvedDataDir);
  const entry = {
    id: projectId,
    name: projectName,
    repo: projectRepo,
    dir: resolvedRepoDir,
    dialogue_dir: dialogueDir,
  };

  const existingIdx = registry.projects.findIndex((p) => p.id === projectId);
  const updated = existingIdx !== -1;
  const nextProjects = [...registry.projects];
  if (updated) {
    nextProjects[existingIdx] = entry;
  } else {
    nextProjects.push(entry);
  }

  const registryPath = saveRegistry(resolvedDataDir, {
    version: REGISTRY_VERSION,
    projects: nextProjects,
  });

  return { project: entry, updated, registryPath };
}

export function removeProject({ dataDir, id } = {}) {
  if (!isValidProjectId(id)) {
    throw new DesignMapError(
      `Invalid project id "${String(id ?? '')}": must match ${PROJECT_ID_RE}`,
      { code: 'INVALID_PROJECT_ID' },
    );
  }

  const resolvedDataDir = resolveDataDir(dataDir);
  const registry = loadRegistry(resolvedDataDir);
  const existingIdx = registry.projects.findIndex((p) => p.id === id);
  if (existingIdx === -1) {
    throw new DesignMapError(`Project not found: "${id}"`, { code: 'PROJECT_NOT_FOUND' });
  }

  const removed = registry.projects[existingIdx];
  const nextProjects = registry.projects.filter((p) => p.id !== id);
  const registryPath = saveRegistry(resolvedDataDir, {
    version: REGISTRY_VERSION,
    projects: nextProjects,
  });

  return { removed, remaining: nextProjects.length, registryPath };
}
