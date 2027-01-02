import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { findGitRoot } from './check.mjs';
import { DesignMapError, writeFileAtomic } from './schema.mjs';

// Ledgers, audits, signing keys and receipts are private state, so they never live in a repository.

export function expandHome(path) {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}

function realpathOfNearest(path) {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realpathOfNearest(parent), basename(path));
}

/** A bare repository has no `.git` entry, so recognize its own layout. */
function insideBareRepo(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (['HEAD', 'objects', 'refs'].every((name) => existsSync(join(dir, name)))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** Resolve a path for private state, refusing any location inside a git repository. */
export function resolveOutsideGit(rawPath, label, code) {
  const path = resolve(expandHome(rawPath));
  // Check both spellings: a symlink may lead into a repository, or sit inside one.
  for (const candidate of [path, realpathOfNearest(path)]) {
    if (findGitRoot(dirname(candidate)) || insideBareRepo(dirname(candidate))) {
      throw new DesignMapError(`${label} must live outside any git working tree: ${path}`, { code });
    }
  }
  return path;
}

/** Write private state as JSON that only its owner can read. Directories that already exist keep their mode. */
export function writePrivateJson(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}
