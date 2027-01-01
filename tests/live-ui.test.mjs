import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';

// src/ui.html의 실제 스크립트를 최소 가짜 화면 위에서 그대로 실행한다.
const HTML = readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
const SCRIPT = HTML.match(/<script>([\s\S]*?)<\/script>/)[1];

const camel = (name) => name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase());

class El {
  constructor(attrs = {}) {
    this.attrs = {};
    this.dataset = {};
    this.kids = [];
    this.listeners = {};
    this.hidden = false;
    this.scrollTop = 0;
    this.className = '';
    this.classList = { toggle() {} };
    for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
  }
  setAttribute(k, v) {
    this.attrs[k] = v;
    if (k.startsWith('data-')) this.dataset[camel(k)] = v;
  }
  removeAttribute(k) { delete this.attrs[k]; }
  append(...kids) { this.kids.push(...kids); }
  replaceChildren(...kids) { this.kids = kids; }
  after() {}
  focus() {}
  addEventListener(type, fn) { this.listeners[type] = fn; }
  set innerHTML(_) { this.content = { firstChild: new El() }; }
  set textContent(text) { this.kids = [text]; }
  get lastChild() { return this.kids.at(-1); }
  get textContent() { return this.kids.map((k) => (typeof k === 'string' ? k : k.textContent)).join(''); }
}

const bundleOf = (id, title, draft) => ({
  version: 1,
  project: { id, name: id },
  engines: [{ id: 'core', name: 'core', group: 'module', role: '', live_paths: [] }],
  items: [{ id: 'core/a', title, engine: 'core', tier: 'P0', kind: 'mechanism', status: 'planned', scene: title, must_keep: [], not_enough: [], done_when: [], evidence: [], refs: [], adrs: [], issues: [], live_paths: [], ignore_paths: [] }],
  decisions: [{ id: 'd1', kind: 'decided', date: '2026-01-01', title: `결정 ${title}`, now: title, affects: [] }],
  ...(draft && { draft }),
});
const mapOf = (id, cards, milestones, draft = DRAFT) => {
  const base = bundleOf(id, id, draft);
  const items = cards.map(([key, milestone, more]) => ({ ...base.items[0], id: `core/${key}`, title: `카드-${key}`, ...(milestone && { milestone }), ...more }));
  return { ...base, items, ...(milestones && { milestones }) };
};
const DRAFT = { baseCommit: 'abc1234', updatedAt: '2026-01-01T00:00:00.000Z' };

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

async function open({ down = false, hub = true, sse = true, search = '?project=alpha', hash = '', wide = false, bundles } = {}) {
  const app = { calls: [], sources: [], win: {}, doc: {}, projects: ['alpha', 'beta'], bundles: {}, down, gate: null };
  app.bundles = {
    alpha: { draft: bundleOf('alpha', '초안내용', DRAFT), main: bundleOf('alpha', '정식내용', DRAFT) },
    beta: { draft: bundleOf('beta', '베타초안', DRAFT), main: bundleOf('beta', '베타정식', DRAFT) },
  };
  Object.assign(app.bundles, bundles);
  const ids = {};
  for (const [, id] of HTML.matchAll(/\bid="([\w-]+)"/g)) ids[id] = new El();
  ids.draft.hidden = true;
  const tabs = ['map', 'feed'].map((t) => new El({ 'data-tab': t }));
  const views = [...HTML.matchAll(/data-view="(\w+)"/g)].map(([, v]) => new El({ 'data-view': v }));

  const json = (value, status = 200) => ({
    ok: status === 200,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(value),
    json: async () => value,
  });
  const respond = (url) => {
    if (app.down) throw new TypeError('network');
    if (!hub) return url === './bundle.json' ? json(bundleOf('static', '정적내용')) : json({}, 404);
    if (url === './api/projects' || url === './api/projects?view=main') return json({ projects: app.projects.map((id) => ({ id, name: id })) });
    const m = url.match(/^\.\/api\/projects\/(\w+)\/bundle(\?view=main)?$/);
    return m ? json(app.bundles[m[1]][m[2] ? 'main' : 'draft']) : json({}, 404);
  };

  class EventSource {
    constructor(url) { this.url = url; this.readyState = 0; app.sources.push(this); }
    close() { this.readyState = 2; }
  }
  const location = { pathname: '/', search, hash, get href() { return `http://hub/${this.search}${this.hash}`; } };
  const go = (_s, _t, url) => {
    const u = new URL(url, 'http://hub/');
    location.search = u.search;
    location.hash = u.hash;
  };
  const document = {
    hidden: false,
    getElementById: (id) => ids[id],
    querySelectorAll: (sel) => (sel === '[data-tab]' ? tabs : views),
    createElement: () => new El(),
    addEventListener: (type, fn) => { app.doc[type] = fn; },
  };
  vm.runInNewContext(SCRIPT, {
    document,
    location,
    URLSearchParams,
    AbortSignal,
    navigator: { clipboard: { writeText: async (text) => { app.copied = text; } } },
    setTimeout() {},
    history: { pushState: go, replaceState: go },
    matchMedia: () => ({ matches: wide, addEventListener() {} }),
    addEventListener: (type, fn) => { app.win[type] = fn; },
    setInterval: (fn, ms) => { app.tick = fn; app.tickMs = ms; },
    fetch: async (url) => {
      app.calls.push(url);
      const res = respond(url); // 요청 시점의 내용을 응답으로 고정한다
      if (app.gate) await app.gate;
      return res;
    },
    ...(sse && { EventSource }),
  });

  Object.assign(app, {
    ids,
    location,
    document,
    text: () => ids.view.textContent,
    all: (cls, root = ids.view) => {
      const walk = (n) => (n instanceof El ? [n, ...n.kids.flatMap(walk)] : []);
      return walk(root).filter((n) => (n.attrs.class ?? '').split(' ').includes(cls));
    },
    press: (el) => app.click(el.attrs),
    pressed: () => views.find((v) => v.attrs['aria-pressed'] === 'true').dataset.view,
    notify: async () => { app.sources.at(-1).onmessage({ data: 'v' }); await settle(); },
    show: async (view) => {
      ids.draft.listeners.click({ target: { closest: () => views.find((v) => v.dataset.view === view) } });
      await settle();
    },
    click: async (attrs) => {
      const a = new El(attrs);
      a.hash = attrs.href.replace(/^[^#]*/, '');
      a.href = `http://hub/${location.search}${a.hash}`;
      app.win.click({ target: { closest: (s) => (s === 'a' ? a : null) }, button: 0, preventDefault() {} });
      await settle();
    },
    visible: async (on) => { document.hidden = !on; app.doc.visibilitychange(); await settle(); },
    wait: async (seconds) => { for (let i = 0; i < seconds; i++) { app.tick(); await settle(); } },
  });
  await settle();
  return app;
}

describe('live draft UI', () => {
  it('explains why a saved pre-migration draft is inactive until republished', async () => {
    const app = await open();
    app.bundles.alpha.draft = bundleOf('alpha', '정식내용', { ...DRAFT, needsMilestones: true });
    await app.notify();
    assert.match(app.ids['draft-label'].textContent, /출시 시기/);
    assert.equal(app.ids['draft-switch'].hidden, true);
    app.bundles.alpha.draft = bundleOf('alpha', '새 초안', DRAFT);
    await app.notify();
    assert.equal(app.ids['draft-switch'].hidden, false);
    assert.match(app.text(), /새 초안/);
  });

  it('shows the draft by default and keeps view, tab, hash and scroll across live updates', async () => {
    const app = await open();
    assert.equal(app.sources[0].url, './api/events');
    assert.equal(app.ids.draft.hidden, false);
    assert.equal(app.pressed(), 'draft');
    assert.match(app.text(), /초안내용/);

    await app.click({ href: '#feed' });
    app.ids.main.scrollTop = 420;
    await app.show('main');
    assert.equal(app.pressed(), 'main');
    assert.match(app.text(), /결정 정식내용/);

    app.bundles.alpha.main = bundleOf('alpha', '정식갱신', DRAFT);
    await app.notify();
    assert.match(app.text(), /결정 정식갱신/);
    assert.equal(app.pressed(), 'main');
    assert.equal(app.ids.draft.hidden, false);
    assert.equal(app.location.hash, '#feed');
    assert.equal(app.ids.main.scrollTop, 420);

    await app.show('draft');
    assert.match(app.text(), /결정 초안내용/);
  });

  it('restores the default view when the draft ends or the project changes', async () => {
    const app = await open();
    await app.show('main');
    const formal = bundleOf('alpha', '정식내용');
    const before = app.bundles.alpha;
    app.bundles.alpha = { draft: formal, main: formal };
    await app.notify();
    assert.equal(app.ids.draft.hidden, true);

    app.bundles.alpha = before;
    await app.notify();
    assert.equal(app.ids.draft.hidden, false);
    assert.equal(app.pressed(), 'draft');
    assert.match(app.text(), /초안내용/);

    await app.show('main');
    await app.click({ href: '?project=beta', 'data-project': 'beta' });
    assert.equal(app.pressed(), 'draft');
    assert.match(app.text(), /베타초안/);
  });

  it('re-reads once when changes arrive mid-load and lets a view switch win over older requests', async () => {
    const app = await open();
    let release;
    app.gate = new Promise((r) => { release = r; });
    app.sources[0].onmessage({});
    app.bundles.alpha.draft = bundleOf('alpha', '두번째', DRAFT);
    app.sources[0].onmessage({});
    app.sources[0].onmessage({});
    app.calls.length = 0;
    app.gate = null;
    release();
    await settle();
    assert.match(app.text(), /두번째/);
    assert.equal(app.calls.filter((u) => u === './api/projects').length, 1);

    app.gate = new Promise((r) => { release = r; });
    app.sources[0].onmessage({});
    app.gate = null;
    await app.show('main');
    release();
    await settle();
    assert.match(app.text(), /정식내용/);
    assert.equal(app.pressed(), 'main');
  });

  it('polls every second without a live stream and reconnects after a closed one', async () => {
    for (const sse of [true, false]) {
      const app = await open({ sse });
      assert.equal(app.tickMs, 1000);
      if (sse) {
        await app.notify();
        app.calls.length = 0;
        await app.wait(1);
        assert.deepEqual(app.calls, []);
        app.sources[0].readyState = 2;
        app.sources[0].onerror();
      }
      app.bundles.alpha.draft = bundleOf('alpha', '폴링갱신', DRAFT);
      await app.wait(1);
      assert.match(app.text(), /폴링갱신/);
      assert.equal(app.sources.length, sse ? 2 : 0);
    }
  });

  it('keeps the last content through an outage and recovers, including a failed first load', async () => {
    const app = await open();
    app.down = true;
    await app.wait(1);
    assert.match(app.text(), /초안내용/);
    assert.match(app.ids.err.textContent, /불러오지 못했습니다/);
    app.down = false;
    await app.wait(1);
    assert.match(app.text(), /초안내용/);
    assert.equal(app.ids.err.textContent, '');

    app.down = true;
    await app.click({ href: '?project=beta', 'data-project': 'beta' });
    assert.equal(app.text(), '');
    assert.equal(app.ids.draft.hidden, true);
    app.down = false;
    await app.wait(1);
    assert.match(app.text(), /베타초안/);

    const cold = await open({ down: true });
    assert.equal(cold.text(), '');
    cold.down = false;
    await cold.wait(1);
    assert.match(cold.text(), /초안내용/);
    assert.equal(cold.sources.length, 1);
  });

  it('rests while hidden and catches up with a fresh stream when visible again', async () => {
    const app = await open();
    await app.notify();
    await app.visible(false);
    assert.equal(app.sources[0].readyState, 2);
    app.calls.length = 0;
    await app.wait(6);
    assert.deepEqual(app.calls, []);
    app.bundles.alpha.draft = bundleOf('alpha', '복귀갱신', DRAFT);
    await app.visible(true);
    assert.match(app.text(), /복귀갱신/);
    assert.equal(app.sources.length, 2);
  });

  it('keeps static sites on bundle.json with no stream, no draft controls and 5s refresh', async () => {
    const app = await open({ hub: false, search: '' });
    assert.match(app.text(), /정적내용/);
    assert.equal(app.ids.draft.hidden, true);
    assert.equal(app.sources.length, 0);
    app.calls.length = 0;
    await app.wait(4);
    assert.deepEqual(app.calls, []);
    await app.wait(1);
    assert.deepEqual(app.calls, ['./bundle.json']);
  });
});

describe('milestones', () => {
  const V1 = { id: 'v1.0+rc_1', label: '첫 공개', version: 'v1.0', note: '친구에게 공개' };
  const V2 = { id: 'later', label: '확장' };
  const cards = [
    ['a', V1.id, { status: 'verified' }],
    ['b', V1.id, { status: 'in_progress', tier: 'P1' }],
    ['c', V2.id, { dialogue: 'needed' }],
    ['d', undefined, {}],
  ];
  const start = (over = {}) => open({ bundles: { alpha: { draft: mapOf('alpha', cards, [V1, V2]), main: mapOf('alpha', cards.slice(0, 1), [V1]) } }, ...over });
  const chips = (app) => app.all('ms').filter((n) => n.attrs.class.startsWith('chip'));
  const chip = (app, name) => chips(app).find((n) => n.textContent.startsWith(name));
  const active = (app) => chips(app).filter((n) => n.attrs['aria-current']).map((n) => n.textContent);
  const shown = (app) => [...new Set(app.all('row').map((n) => n.attrs['data-row']).filter(Boolean))].map((id) => id.slice(5)).sort().join('');

  it('leaves maps without milestones untouched', async () => {
    const app = await open();
    assert.deepEqual(app.all('ms'), []);
    assert.doesNotMatch(app.text(), /마일스톤/);
  });

  it('shows progress in declaration order, badges, and filters combined with the existing ones', async () => {
    const app = await start();
    const progress = ['전체검증 1/4 · 남은 3', 'v1.0 · 첫 공개검증 1/2 · 남은 1', '확장검증 0/1 · 남은 1'];
    assert.deepEqual(chips(app).map((n) => n.textContent), progress);
    assert.equal(shown(app), 'abcd');
    const badges = Object.fromEntries(app.all('row').map((n) => [n.attrs['data-row'], app.all('ms', n).map((b) => b.textContent).join()]));
    assert.deepEqual(badges, { 'core/a': 'v1.0', 'core/b': 'v1.0', 'core/c': '확장', 'core/d': '' });

    await app.press(chip(app, 'v1.0'));
    assert.equal(app.location.hash, '#m=v1.0%2Brc_1');
    assert.equal(shown(app), 'ab');
    assert.deepEqual(active(app), [progress[1]]);
    assert.match(app.text(), /친구에게 공개/);

    await app.press(app.all('chip').find((n) => n.textContent.startsWith('P1')));
    assert.equal(app.location.hash, '#uP1&m=v1.0%2Brc_1');
    assert.equal(shown(app), 'b');
    assert.deepEqual(chips(app).map((n) => n.textContent), progress);

    await app.press(chip(app, '확장'));
    assert.equal(shown(app), '');
    assert.match(app.text(), /해당 항목 없음/);
    await app.press(chip(app, '전체'));
    assert.equal(app.location.hash, '#uP1');
    assert.equal(shown(app), 'b');

    for (const [hash, want] of [['#sverified&m=v1.0%2Brc_1', 'a'], ['#dneeded&m=later', 'c'], ['#ecore&m=later', 'c'], ['#m=v1.0+rc_1', 'ab'], ['#m=%E0%A4%A', 'abcd']]) {
      assert.equal(shown(await start({ hash })), want, hash);
    }
  });

  it('keeps the filter through detail navigation and puts the milestone in detail and copied briefs', async () => {
    const app = await start({ hash: '#m=v1.0%2Brc_1' });
    await app.press(app.all('row').find((n) => n.attrs['data-row'] === 'core/a'));
    assert.match(app.text(), /마일스톤 v1\.0 · 첫 공개/);
    assert.match(app.text(), /친구에게 공개/);
    for (const btn of app.all('btn')) {
      await btn.listeners.click();
      assert.match(app.copied, /- \*\*마일스톤:\*\* v1\.0 · 첫 공개 \(`v1\.0\+rc_1`\) — 친구에게 공개\n/);
    }
    const pager = () => app.all('pager')[0].kids;
    assert.deepEqual(pager().map((n) => n.textContent), ['카드-b']);
    await app.press(pager()[0]);
    assert.deepEqual(pager().map((n) => n.textContent), ['카드-a']);
    await app.press(app.all('back', app.ids.bar)[0]);
    assert.equal(shown(app), 'ab');

    const plain = await start({ hash: '#xcore/d' });
    await plain.all('btn')[0].listeners.click();
    assert.doesNotMatch(plain.text() + plain.copied, /마일스톤/);

    const wide = await start({ wide: true, hash: '#xcore/a&m=v1.0%2Brc_1' });
    assert.equal(wide.ids.panel.hidden, false);
    assert.equal(shown(wide), 'ab');
  });

  it('follows live version, assignment and deletion changes without losing the open detail', async () => {
    const app = await start({ hash: '#m=v1.0%2Brc_1' });
    const next = { ...V1, version: 'v1.1' };
    app.bundles.alpha.draft = mapOf('alpha', [cards[0], ['b', V2.id, {}], cards[2], cards[3]], [next, V2]);
    await app.notify();
    assert.equal(shown(app), 'a');
    assert.deepEqual(active(app), ['v1.1 · 첫 공개검증 1/1 · 남은 0']);
    assert.equal(chip(app, '확장').textContent, '확장검증 0/2 · 남은 2');

    await app.press(app.all('row')[0]);
    app.bundles.alpha.draft = mapOf('alpha', [['a', V2.id, {}], ['b', V1.id, {}]], [next, V2]);
    await app.notify();
    assert.match(app.text(), /마일스톤 확장/);
    assert.deepEqual(app.all('pager')[0].kids.map((n) => n.attrs.href), ['#xcore/b']);

    app.bundles.alpha.draft = mapOf('alpha', [['b', V1.id, {}]], [next, V2]);
    await app.notify();
    assert.equal(shown(app), 'b');

    app.bundles.alpha.draft = mapOf('alpha', [['b', undefined, {}], ['c', V2.id, {}]], [V2]);
    await app.notify();
    assert.equal(shown(app), 'bc');
    assert.deepEqual(active(app), ['전체검증 0/2 · 남은 2']);

    app.bundles.alpha.draft = mapOf('alpha', [['b']]);
    await app.notify();
    assert.deepEqual(app.all('ms'), []);
    assert.equal(shown(app), 'b');
  });

  it('falls back to every card when the other view or project lacks the milestone', async () => {
    const app = await start({ hash: '#m=later' });
    assert.equal(shown(app), 'c');
    await app.show('main');
    assert.equal(shown(app), 'a');
    assert.deepEqual(active(app), ['전체검증 1/1 · 남은 0']);
    await app.show('draft');
    assert.equal(shown(app), 'c');
    await app.click({ href: '?project=beta', 'data-project': 'beta' });
    assert.equal(app.location.hash, '');
    assert.deepEqual(app.all('ms'), []);
    assert.match(app.text(), /베타초안/);
  });

  it('shows declared QA scenarios on a card without claiming a result, and nothing without a contract', async () => {
    const bundle = mapOf('alpha', [['a', undefined, { qa_exempt: 'library-only' }], ['b']]);
    const scenario = { id: 'a.main', title: 'First screen', feature: 'a', cards: ['core/a'], entry: 'ui', tier: 'offline', lane: 'offline', core: true, gap: { owner: 'web', expected_failure: { error: 'boom' } } };
    const qa = { scenarios: [scenario], grandfathered: ['core/b'] };
    const app = await open({ hash: '#xcore/a', bundles: { alpha: { draft: { ...bundle, qa }, main: bundle } } });
    assert.match(app.text(), /QA 시나리오 \(선언\)/);
    assert.match(app.text(), /실행 결과가 아닙니다/);
    assert.match(app.text(), /a\.main · 오프라인 · 핵심First screen열린 간극 · 담당 web/);
    assert.match(app.text(), /QA 면제 · 라이브러리 전용/);
    assert.doesNotMatch(app.text(), /QA 대기|통과/);
    await app.click({ href: '#xcore/b' });
    assert.match(app.text(), /QA 대기/);
    assert.match(app.text(), /연결된 시나리오가 없습니다/);
    await app.show('main');
    assert.doesNotMatch(app.text(), /QA/);
  });
});
