import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { buildBundle } from './build.mjs';
import { authorizeDraft, clearDraft, loadProject, saveDraft } from './drafts.mjs';
import { createEvents } from './events.mjs';
import { isValidProjectId, loadRegistry, resolveDataDir } from './projects.mjs';
import { DesignMapError, STATUSES, effectiveDialogue } from './schema.mjs';

const UI_TEMPLATE_PATH = fileURLToPath(new URL('./ui.html', import.meta.url));

const BASE_HEADERS = Object.freeze({
  'cache-control': 'no-cache',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
});

function sendJson(res, statusCode, payload, method = 'GET') {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(statusCode, {
    ...BASE_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(method === 'HEAD' ? undefined : body);
}

function sendHtml(res, statusCode, html, method = 'GET') {
  res.writeHead(statusCode, {
    ...BASE_HEADERS,
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
  });
  res.end(method === 'HEAD' ? undefined : html);
}

function summarizeProject(dataDir, project, viewMain) {
  try {
    const loaded = loadProject(dataDir, project, viewMain);
    const items = Array.isArray(loaded.map?.items) ? loaded.map.items : [];
    const decisions = Array.isArray(loaded.decisions?.entries) ? loaded.decisions.entries : [];

    const counts = {
      total: items.length,
      dialogue_needed: 0,
      shallow: 0,
      in_progress: 0,
      planned: 0,
      verified: 0,
      gate: 0,
    };

    for (const item of items) {
      if (STATUSES.includes(item?.status)) counts[item.status]++;
      if (effectiveDialogue(item, decisions) === 'needed') counts.dialogue_needed++;
    }
    for (const entry of decisions) {
      if (entry?.kind === 'gate') counts.gate++;
    }

    return {
      id: project.id,
      name: project.name,
      repo: project.repo ?? '',
      counts,
    };
  } catch (err) {
    return {
      id: project.id,
      name: project.name,
      repo: project.repo ?? '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const MAX_DRAFT_BYTES = 2 * 1024 * 1024;

async function writeDraft(req, res, dataDir, project, events) {
  const status = authorizeDraft(dataDir, req.headers.authorization);
  if (status !== 200) {
    return sendJson(res, status, { error: status === 403 ? 'Draft writes disabled' : 'Draft token required' });
  }
  let draft = null;
  if (req.method === 'DELETE') {
    clearDraft(dataDir, project);
  } else {
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return sendJson(res, 415, { error: 'Expected application/json' });
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > MAX_DRAFT_BYTES) return sendJson(res, 413, { error: 'Draft exceeds 2 MiB' });
      chunks.push(chunk);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      draft = saveDraft(dataDir, project, body);
    } catch (err) {
      if (err instanceof SyntaxError || err instanceof TypeError) {
        return sendJson(res, 400, { error: 'Invalid draft JSON or field type' });
      }
      if (err instanceof DesignMapError) return sendJson(res, 400, { error: err.message });
      throw err;
    }
  }
  events.publish();
  sendJson(res, 200, { ok: true, draft });
}

export function createRequestHandler(dataDir) {
  const root = resolveDataDir(dataDir);
  const uiHtml = readFileSync(UI_TEMPLATE_PATH, 'utf8');
  const events = createEvents(root);

  return async function handleRequest(req, res) {
    const method = req.method || 'GET';
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { error: 'Invalid request URL' }, method);
    }
    const { pathname } = url;
    const route = pathname.match(/^\/api\/projects\/(.+)\/(bundle|draft)$/);
    const write = route?.[2] === 'draft';
    const allowed = write ? ['POST', 'DELETE'] : ['GET', 'HEAD'];
    if (!allowed.includes(method)) {
      res.setHeader('allow', allowed.join(', '));
      return sendJson(res, 405, { error: 'Method not allowed' }, method);
    }

    try {
      if (pathname === '/' || pathname === '/index.html') {
        return sendHtml(res, 200, uiHtml, method);
      }
      if (pathname === '/api/events') {
        res.writeHead(200, {
          ...BASE_HEADERS,
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'x-accel-buffering': 'no',
        });
        if (method === 'HEAD') return res.end();
        return events.subscribe(res);
      }
      if (pathname === '/api/health') {
        const { projects } = loadRegistry(root);
        return sendJson(res, 200, { ok: true, projects: projects.length }, method);
      }
      const viewMain = url.searchParams.get('view') === 'main';
      if (pathname === '/api/projects') {
        const projects = loadRegistry(root).projects.map(p => summarizeProject(root, p, viewMain));
        return sendJson(res, 200, { projects }, method);
      }
      if (!route) return sendJson(res, 404, { error: 'Not found' }, method);

      let id;
      try {
        id = decodeURIComponent(route[1]);
      } catch {
        return sendJson(res, 400, { error: 'Invalid project id' }, method);
      }
      if (!isValidProjectId(id)) return sendJson(res, 400, { error: 'Invalid project id' }, method);
      const project = loadRegistry(root).projects.find(p => p.id === id);
      if (!project) return sendJson(res, 404, { error: `Project not found: "${id}"` }, method);
      if (write) return await writeDraft(req, res, root, project, events);

      const loaded = loadProject(root, project, viewMain);
      const bundle = buildBundle(loaded);
      if (loaded.draft) bundle.draft = loaded.draft;
      return sendJson(res, 200, bundle, method);
    } catch (err) {
      const error = write ? 'Could not update draft' : err.message;
      sendJson(res, 500, { ok: false, error }, method);
    }
  };
}

export async function startServer({
  dataDir,
  host = '127.0.0.1',
  port = 8796,
} = {}) {
  const resolvedDataDir = resolveDataDir(dataDir);
  const server = createServer(createRequestHandler(resolvedDataDir));

  await new Promise((resolvePromise, rejectPromise) => {
    const onError = (err) => {
      server.off('listening', onListening);
      rejectPromise(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolvePromise();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const displayHost = typeof addr === 'object' && addr && addr.address !== '::'
    ? addr.address
    : host;
  const url = `http://${displayHost}:${actualPort}`;

  const close = () =>
    new Promise((resolveClose, rejectClose) => {
      server.close((err) => {
        if (err) rejectClose(err);
        else resolveClose();
      });
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });

  return {
    server,
    url,
    host: displayHost,
    port: actualPort,
    dataDir: resolvedDataDir,
    close,
  };
}
