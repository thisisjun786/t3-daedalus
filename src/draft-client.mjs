import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isValidProjectId } from './projects.mjs';
import { DESIGN_MAP_DIR, readJsonFile } from './schema.mjs';

function hubToken(host) {
  let token = process.env.DESIGN_MAP_DRAFT_TOKEN?.trim();
  if (!token) {
    try {
      token = readFileSync(join(homedir(), '.config', 'design-map', 'hubs', host + '.token'), 'utf8').trim();
    } catch {
      throw new Error(`Set DESIGN_MAP_DRAFT_TOKEN or configure ~/.config/design-map/hubs/${host}.token`);
    }
  }
  if (!/^[!-~]+$/.test(token)) throw new Error('Invalid draft token');
  return token;
}

export async function updateDraft(action, { hub, project, dir, baseCommit, note }) {
  if (!['push', 'clear'].includes(action) || !hub || !isValidProjectId(project)) {
    throw new Error('Usage: design-map draft <push|clear> --hub <url> --project <id> [--dir <repo>]');
  }
  if (!URL.canParse(hub) || /[?#\s]/.test(hub)) throw new Error('Invalid hub URL');
  const url = new URL(hub);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !loopback)) {
    throw new Error('Use HTTPS or loopback HTTP without embedded credentials');
  }

  const token = hubToken(url.host);
  const headers = { authorization: 'Bearer ' + token };
  let body;
  if (action === 'push') {
    const read = name => readJsonFile(join(dir, DESIGN_MAP_DIR, name), DESIGN_MAP_DIR + '/' + name);
    body = JSON.stringify({ map: read('map.json'), decisions: read('decisions.json'), baseCommit, note });
    headers['content-type'] = 'application/json';
  }

  url.pathname = url.pathname.replace(/\/+$/, '') + '/api/projects/' + project + '/draft';
  const res = await fetch(url, {
    method: action === 'push' ? 'POST' : 'DELETE',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers,
    body,
  });
  const result = await res.json().catch(() => null);
  if (!res.ok || result?.ok !== true) {
    const reason = String(result?.error || res.statusText).replaceAll(token, '[redacted]').slice(0, 500);
    throw new Error(`Draft ${action} failed (HTTP ${res.status}): ${reason}`);
  }
  return result.draft;
}
