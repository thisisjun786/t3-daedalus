import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { initDesignMap } from '../src/init.mjs';
import { addProject } from '../src/projects.mjs';
import { loadDesignMap } from '../src/schema.mjs';
import { startServer } from '../src/server.mjs';

const run = promisify(execFile);
const bin = fileURLToPath(new URL('../bin/design-map.mjs', import.meta.url));

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'design-map-live-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'example');
  const dataDir = join(root, 'data');
  initDesignMap(repo, { name: 'Example', repo: 'org/example' });
  addProject({ dataDir, dir: repo, id: 'custom-id' });
  const { map, decisions, dir } = loadDesignMap(repo);
  map.items[0].dialogue = 'needed';
  decisions.entries[0].now = '대담 중인 변경';
  const body = { map, decisions, baseCommit: 'abc1234', note: 'local memo' };
  const token = randomBytes(32).toString('hex');
  const auth = { authorization: 'Bearer ' + token };
  const verifier = join(dataDir, 'draft-token.sha256');
  writeFileSync(verifier, createHash('sha256').update(token).digest('hex') + '\n');
  const hub = await startServer({ dataDir, port: 0 });
  t.after(() => hub.close());
  const base = hub.url + '/api/projects/custom-id';
  const post = (payload = body, headers = auth, url = base) => fetch(url + '/draft', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  const get = async (suffix = '') => (await fetch(base + '/bundle' + suffix)).json();
  const clear = (headers = auth) => fetch(base + '/draft', { method: 'DELETE', headers });
  return { root, repo, dir, dataDir, body, token, auth, verifier, hub, base, post, get, clear };
}

test('a validated draft persists separately, updates counts and decisions and can be cleared twice', async t => {
  const { dataDir, repo, dir, body, hub, post, get, clear } = await fixture(t);
  const original = await get();
  const result = await post();
  assert.equal(result.status, 200);
  assert.equal((await result.json()).ok, true);
  const bundle = await get();
  assert.equal(bundle.draft.baseCommit, body.baseCommit);
  assert.equal(bundle.items[0].effective_dialogue, 'needed');
  assert.equal(bundle.items[0].linked_decisions[0].line, body.decisions.entries[0].now);
  assert.equal(JSON.stringify(bundle).includes(body.note), false);
  const { draft, ...main } = await get('?view=main');
  assert.deepEqual(draft, bundle.draft);
  assert.deepEqual(main, original);
  assert.equal((await (await fetch(hub.url + '/api/projects')).json()).projects[0].counts.dialogue_needed, 1);
  const formal = await fetch(hub.url + '/api/projects?view=main');
  assert.equal((await formal.json()).projects[0].counts.dialogue_needed, 0);
  assert.equal(loadDesignMap(repo).map.items[0].dialogue, undefined);
  const file = join(dataDir, 'drafts/custom-id/draft.json');
  assert.equal(JSON.parse(readFileSync(file)).note, body.note);
  assert.equal(existsSync(join(dir, 'draft.json')), false);
  const restarted = await startServer({ dataDir, port: 0 });
  t.after(() => restarted.close());
  const saved = await fetch(restarted.url + '/api/projects/custom-id/bundle');
  assert.deepEqual(await saved.json(), bundle);
  assert.equal((await clear()).status, 200);
  assert.equal((await clear()).status, 200);
  assert.equal(existsSync(file), false);
  assert.deepEqual(await get(), original);
});

test('each project owns its draft, repeated pushes replace it and already published data needs no overlay', async t => {
  const { repo, dataDir, hub, body, base, post, get } = await fixture(t);
  addProject({ dataDir, dir: repo, id: 'other-view' });
  const other = base.replace('custom-id', 'other-view');
  assert.equal((await post()).status, 200);
  body.decisions.entries[0].now = '다음 합의';
  assert.equal((await post(body, undefined, other)).status, 200);
  assert.equal((await get()).decisions[0].now, '대담 중인 변경');
  assert.equal((await post()).status, 200);
  assert.equal((await get()).decisions[0].now, '다음 합의');

  const { map, decisions } = loadDesignMap(repo);
  const published = await post({ map, decisions });
  assert.deepEqual(await published.json(), { ok: true, draft: null });
  assert.equal((await get()).draft, undefined);
  assert.ok((await (await fetch(other + '/bundle')).json()).draft);
  assert.equal((await fetch(hub.url + '/drafts/other-view/draft.json')).status, 404);
});

test('legacy drafts cannot hide a newly adopted release plan or overwrite it', async t => {
  const { dir, body, dataDir, post, get } = await fixture(t);
  const path = join(dir, 'map.json');
  const official = readFileSync(path, 'utf8');
  const legacy = JSON.parse(official);
  delete legacy.policy.require_milestone;
  delete legacy.milestones;
  delete legacy.items[0].milestone;
  writeFileSync(path, JSON.stringify(legacy));
  const oldDraft = { ...body, map: legacy };
  assert.equal((await post(oldDraft)).status, 200);
  assert.equal((await get()).milestones, undefined);
  writeFileSync(path, official);
  const current = await get();
  assert.equal(current.draft.needsMilestones, true);
  assert.equal(current.items[0].milestone, 'first-release');
  assert.ok(existsSync(join(dataDir, 'drafts/custom-id/draft.json')));
  assert.equal((await post(oldDraft)).status, 400);
  assert.equal((await post()).status, 200);
  assert.equal((await get()).draft.needsMilestones, undefined);
});

test('token is mandatory for either write, including when the server is unconfigured', async t => {
  const { verifier, post, clear, get } = await fixture(t);
  assert.equal((await post(undefined, {})).status, 401);
  assert.equal((await post(undefined, { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await post()).status, 200);
  assert.equal((await clear({})).status, 401);
  rmSync(verifier);
  assert.equal((await clear()).status, 403);
  assert.equal((await post()).status, 403);
  assert.ok((await get()).draft);
});

test('bad or cross-project uploads leave the previous draft untouched', async t => {
  const { body, auth, post, get, base } = await fixture(t);
  assert.equal((await post()).status, 200);
  const original = await get();
  assert.equal((await post('{')).status, 400);
  assert.equal((await post(body, undefined, base.replace('custom-id', 'missing'))).status, 404);
  assert.equal((await post(body, undefined, base.replace('custom-id', '..%2Fother'))).status, 400);
  assert.equal((await post(body, { ...auth, 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post(' '.repeat(2 * 1024 * 1024 + 1))).status, 413);
  for (const invalid of [
    {}, { ...body, decisions: null }, { ...body, baseCommit: 'invalid' }, { ...body, note: {} },
    { ...body, map: { ...body.map, project: { ...body.map.project, id: 'another' } } },
    { ...body, map: { ...body.map, version: -1 } },
    { ...body, evidence: {} },
  ]) {
    assert.equal((await post(invalid)).status, 400);
  }
  body.map.items[0].evidence = ['missing'];
  assert.equal((await post()).status, 400);
  assert.deepEqual(await get(), original);
});

test('the stream announces writes and sync, only matching main data retires the draft', { timeout: 10000 }, async t => {
  const { dir, dataDir, body, hub, post, get, clear } = await fixture(t);
  const events = await fetch(hub.url + '/api/events', { signal: AbortSignal.timeout(9000) });
  assert.match(events.headers.get('content-type'), /text\/event-stream/);
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  let pending = '';
  async function nextEvent() {
    for (;;) {
      const match = pending.match(/^data: (.+)\n\n/m);
      if (match) {
        pending = pending.slice(match.index + match[0].length);
        return match[1];
      }
      const { done, value } = await reader.read();
      assert.equal(done, false);
      pending += value;
    }
  }
  const initial = await nextEvent();
  const { map, decisions } = body;
  assert.equal((await post({ map, decisions })).status, 200);
  const pushed = await nextEvent();
  assert.notEqual(pushed, initial);
  await clear();
  assert.notEqual(await nextEvent(), pushed);
  await post();
  await nextEvent();
  writeFileSync(join(dir, 'map.json'), JSON.stringify(map));
  await nextEvent();
  assert.ok((await get()).draft, 'partial sync must keep the draft');
  writeFileSync(join(dir, 'decisions.json'), JSON.stringify(decisions, null, 4));
  await nextEvent();
  const bundle = await get();
  assert.equal(bundle.draft, undefined);
  assert.equal(bundle.items[0].effective_dialogue, 'needed');
  assert.equal(existsSync(join(dataDir, 'drafts/custom-id/draft.json')), false);
});

test('draft CLI uses a host-specific token, sends only the two documents, and clears from any directory', async t => {
  const { root, token, hub, body, get } = await fixture(t);
  const repo = join(root, 'client');
  const dir = join(repo, '.design-map');
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env, HOME: root, DESIGN_MAP_DRAFT_TOKEN: '' };
  const args = ['--project', 'custom-id', '--hub', hub.url + '/'];
  const cli = (action, ...flags) => run(process.execPath, [bin, 'draft', action, ...args, ...flags], { env });
  const push = () => cli('push', '--dir', repo, '--note', body.note, '--base-commit', body.baseCommit);
  body.map.milestones = [{ id: 'first-release', version: '0.0.1', label: '첫 출시' }];
  body.map.items[0].milestone = 'first-release';
  writeFileSync(join(dir, 'map.json'), JSON.stringify(body.map));
  writeFileSync(join(dir, 'decisions.json'), JSON.stringify(body.decisions));
  writeFileSync(join(dir, 'private.txt'), 'do not upload');
  await assert.rejects(push, /token/i);
  const config = join(root, '.config/design-map/hubs');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, new URL(hub.url).host + '.token'), token + '\n', { mode: 0o600 });
  const result = await push();
  assert.equal((result.stdout + result.stderr).includes(token), false);
  const bundle = await get();
  assert.equal(bundle.draft.baseCommit, body.baseCommit);
  assert.deepEqual(bundle.milestones, body.map.milestones);
  assert.equal(bundle.items[0].milestone, 'first-release');
  assert.equal((await get('?view=main')).milestones[0].version, undefined);
  delete body.map.items[0].milestone;
  writeFileSync(join(dir, 'map.json'), JSON.stringify(body.map));
  await assert.rejects(push, /milestone: required/);
  body.map.items[0].milestone = 'next';
  writeFileSync(join(dir, 'map.json'), JSON.stringify(body.map));
  await assert.rejects(push, /unknown milestone/);
  assert.deepEqual(await get(), bundle);
  body.map.milestones.push({ id: 'next', version: '0.1.0', label: '다음' });
  writeFileSync(join(dir, 'map.json'), JSON.stringify(body.map));
  await push();
  assert.equal((await get()).items[0].milestone, 'next');
  assert.equal(bundle.decisions[0].now, body.decisions.entries[0].now);
  assert.equal(JSON.stringify(bundle).includes('do not upload'), false);
  env.DESIGN_MAP_DRAFT_TOKEN = 'wrong';
  await assert.rejects(() => cli('clear'), /401/);
  env.DESIGN_MAP_DRAFT_TOKEN = token;
  await cli('clear');
  assert.equal((await get()).draft, undefined);
  await assert.rejects(() => run(process.execPath, [
    bin, 'draft', 'clear', '--project', 'example', '--hub', 'http://example.org',
  ], { env }), /loopback|https|localhost/i);
});
