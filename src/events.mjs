import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadRegistry } from './projects.mjs';
import { DESIGN_MAP_DIR } from './schema.mjs';

function stamp(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat && [stat.ino, stat.size, stat.mtimeMs];
}

// A single metadata scan per second for all open tabs. No git process or
// project JSON parsing on the idle path, even with a large decision feed.
function snapshot(dataDir) {
  try {
    const { projects } = loadRegistry(dataDir);
    return JSON.stringify([stamp(join(dataDir, 'projects.json')), projects.map(({ dir }) => {
      try {
        const base = join(dir, DESIGN_MAP_DIR);
        const evidence = join(base, 'evidence');
        const files = stamp(evidence) ? readdirSync(evidence).filter(f => f.endsWith('.json')) : [];
        return [
          stamp(join(base, 'map.json')), stamp(join(base, 'decisions.json')),
          files.map(f => [f, stamp(join(evidence, f))]),
        ];
      } catch {
        return null; // One broken project must not silence the others.
      }
    })]);
  } catch {
    return null;
  }
}

export function createEvents(dataDir) {
  const clients = new Set();
  let version = 0;
  let timer;

  function publish() {
    version++;
    for (const res of clients) res.write(`data: ${version}\n\n`);
  }

  function subscribe(res) {
    if (!clients.size) {
      let previous = snapshot(dataDir);
      let ticks = 0;
      timer = setInterval(() => {
        const current = snapshot(dataDir);
        if (previous !== current) {
          previous = current;
          publish();
        }
        if (++ticks % 15 === 0) {
          for (const client of clients) client.write(': keep-alive\n\n');
        }
      }, 1000);
      timer.unref();
    }
    clients.add(res);
    res.write(`retry: 1000\ndata: ${version}\n\n`);
    res.once('close', () => {
      clients.delete(res);
      if (!clients.size) clearInterval(timer);
    });
  }
  return { publish, subscribe };
}
