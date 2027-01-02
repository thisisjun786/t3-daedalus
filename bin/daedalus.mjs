#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDesignMap } from '../src/init.mjs';
import { checkDesignMap } from '../src/check.mjs';
import { listSummary, renderBrief } from '../src/brief.mjs';
import { buildSite } from '../src/build.mjs';
import { openIssue } from '../src/issue.mjs';
import { addProject, listProjects, removeProject } from '../src/projects.mjs';
import { updateDraft } from '../src/draft-client.mjs';
import { startServer } from '../src/server.mjs';
import {
  formatAuditNext,
  formatPacket,
  formatRecord,
  nextAudit,
  openAudit,
  packetAudit,
  recordAudit,
} from '../src/audit.mjs';
import {
  archiveGoal,
  checkGoal,
  formatGoalCheck,
  formatNext,
  initGoal,
  nextTracks,
  renderGoalBrief,
} from '../src/goal.mjs';
import { runQaCommand } from '../src/qa-cli.mjs';

const PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url));
const PKG = JSON.parse(readFileSync(PKG_PATH, 'utf8'));

const INVOKED_AS = basename(process.argv[1] ?? '', '.mjs');
const NAME = ['ddl', 'design-map'].includes(INVOKED_AS) ? INVOKED_AS : 'daedalus';

const HELP_TEXT = `${NAME} v${PKG.version} — Design Map, anti-shallow briefs & hardened goal ledger (aliases: daedalus, ddl, design-map)

Usage:
  ${NAME} <command> [options]

Commands:
  init     [--dir <path>] [--name <name>] [--repo <owner/repo>] [--workspace cargo|npm|none] [--force]
           Scaffold .design-map/ (map.json, decisions.json, POLICY.md) and GitHub Actions workflow.

  check    [--dir <path>] [--check-doc] [--doc <path>]
           Validate schema, length caps, grounding, verified proof gate, and repo drift.

  brief    [id] [--dir <path>] [--list] [--agent | --issue]
           Print item summary (--list) or anti-shallow Markdown brief for an agent or GitHub issue.

  issue    open <id> [--dir <path>] [--dry-run] [--doc <path>] [--title <title>] [--milestone <title>]
           Open a GitHub issue for an aligned item on start and link its number in map.json (idempotent).

  build    [--dir <path>] [--out <dir>] [--write-doc] [--doc <path>]
           Build static 2-tab web viewer (index.html + bundle.json) and optional docs/DESIGN-MAP.md.

  project  add <repo-dir> [--data <dir>] [--id <id>] [--name <name>]
           list [--data <dir>]
           remove <id> [--data <dir>]
           Manage projects registered in the multi-project hub (<data>/projects.json).

  draft    push --hub <url> --project <id> [--dir <repo>] [--base-commit <sha>] [--note <text>]
           clear --hub <url> --project <id>
           Push local .design-map/map.json + decisions.json to a hub draft, or clear the draft.

  serve    [--data <dir>] [--host 127.0.0.1] [--port 8796]
           Run the zero-dependency multi-project web hub and JSON API server.

  goal     init --milestone <id> [--dir <repo>] [--ledger <path>] [--force] [--allow-stale-head]
           Seed a private ledger with every incomplete card in the milestone.
           --force first backs up the ledger it replaces. Refuses uncommitted .design-map/ edits, and a HEAD that is
           behind or diverged from the last fetched default branch unless --allow-stale-head is given.
           archive [--dir <repo>] [--ledger <path>] [--label <tag>]
           Move the active ledger into archive/ beside it, even when it no longer matches the map.
           check [--dir <repo>] [--ledger <path>] [--final] [--gh]
           Validate the card partition, track graph and gates. --final requires proof of completion,
           a clean .design-map/ and HEAD at the default branch.
           next [--dir <repo>] [--ledger <path>] [--gh] [--json]
           List tracks ready to launch, and why the others are blocked.
           brief <track-id> [--dir <repo>] [--ledger <path>] [--blocklist <path>]
           Compile a launch brief. Fails if private text would leak.
           Ledgers live outside git (default ~/.local/share/t3-workflow/goals/<project-id>.json).

  goal audit  open [--dir <repo>] [--ledger <path>] [--out <path>] [--loop <id>] [--max <N>] [--no-gh]
           Check the baseline, pin HEAD, freeze the ledger hash and list contract edits since base.
           next [--dir <repo>] [--file <audit.json>] [--json]
           Print the next wave of audit seats with briefs, the candidates to adjudicate, or the stop status.
           record <receipt.json> [--dir <repo>] [--file <audit.json>]
           Record one receipt: pass, refill, adjudication or settle (omitted seats).
           packet [--dir <repo>] [--file <audit.json>] [--json] [--public] [--blocklist <path>]
           Render the Drift Packet. --public fails if private text would leak.
           Audit state lives outside git (default ~/.local/share/t3-workflow/audits/<project-id>/<loop-id>.json).
           Without --file, next, record and packet use the most recently opened loop.

  qa       init [--with-ci [--force]] | --signer <id>  [--dir <repo>]
           Seed the opt-in QA contract in .design-map/qa/, or create an Ed25519 signing key outside git.
           --with-ci also scaffolds the QA Offline and QA Proof caller workflows. --force overwrites those two only.
           due --base <ref> [--head <ref>] [--prior <file>] [--json] [--dir <repo>]
           Select the offline scenarios a change makes due. Fails on unreadable git state or a contract regression.
           matrix [--out <file>] [--dir <repo>]
           Generate the Markdown feature-to-scenario matrix.
           run --base <ref> | --scope full|release [--lane <id>] [--sign <signer> [--publish]] [--authorize-live] [--out <file>]
           Run scenarios and classify them as PASS, FAIL, BLOCKED, GAP or CLOSED, with an optional signed receipt.
           verify --base <sha> [--head <sha>] [--lane <id>] [--receipts <dir>] [--gh] [--repo <owner/name>] [--json]
           Check signed receipts against the signers in the base commit. Exits 2 while a receipt is missing.
           Run \`daedalus qa --help\` for every option.

Global Options:
  -h, --help      Show this help message
  -v, --version   Show version
`;

const SWITCHES = new Set([
  'help', 'version', 'force', 'check-doc', 'list', 'agent', 'issue', 'dry-run', 'write-doc',
  'final', 'gh', 'no-gh', 'json', 'public', 'allow-stale-head',
]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const VALUE_FLAGS = new Set([
    'dir',
    'name',
    'repo',
    'workspace',
    'out',
    'doc',
    'data',
    'id',
    'host',
    'port',
    'hub',
    'project',
    'base-commit',
    'note',
    'title',
    'milestone',
    'ledger',
    'label',
    'blocklist',
    'loop',
    'max',
    'file',
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // Any string is truthy, so `--force=false` would turn the switch on. `--force false` is the same mistake.
    const [, name, value] = arg.match(/^--([^=]+)(=.*)?$/s) ?? [];
    if (SWITCHES.has(name) && (value !== undefined || ['true', 'false'].includes(argv[i + 1]))) {
      throw new Error(`Option --${name} takes no value`);
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '-v' || arg === '--version') {
      flags.version = true;
    } else if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        flags[key] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        if (VALUE_FLAGS.has(key)) {
          const next = argv[i + 1];
          if (!next || next.startsWith('-')) {
            throw new Error(`Option --${key} requires a value`);
          }
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const GOAL_USAGE = {
  init: { flags: ['dir', 'ledger', 'milestone', 'force', 'allow-stale-head'], args: 0 },
  archive: { flags: ['dir', 'ledger', 'label'], args: 0 },
  check: { flags: ['dir', 'ledger', 'final', 'gh'], args: 0 },
  next: { flags: ['dir', 'ledger', 'gh', 'json'], args: 0 },
  brief: { flags: ['dir', 'ledger', 'blocklist'], args: 1 },
};
const AUDIT_USAGE = {
  open: { flags: ['dir', 'ledger', 'out', 'loop', 'max', 'no-gh'], args: 0 },
  next: { flags: ['dir', 'file', 'json'], args: 0 },
  record: { flags: ['dir', 'file'], args: 1 },
  packet: { flags: ['dir', 'file', 'json', 'public', 'blocklist'], args: 0 },
};

// A mistyped --final must not silently run the weaker check, so unknown flags are errors here.
function assertGoalArgs(sub, args, flags) {
  const usage = Object.hasOwn(GOAL_USAGE, sub ?? '') ? GOAL_USAGE[sub] : null;
  if (!usage || args.length !== usage.args) {
    throw new Error(
      'Usage: daedalus goal <init --milestone <id> [--force] [--allow-stale-head] | archive [--label <tag>] | check [--final] [--gh] | next [--gh] [--json] | brief <track-id> | audit ...> [--dir <repo>] [--ledger <path>]',
    );
  }
  assertGoalFlags(usage, `goal ${sub}`, flags);
}

function assertGoalFlags(usage, name, flags) {
  for (const [key, value] of Object.entries(flags)) {
    if (!usage.flags.includes(key)) throw new Error(`Unknown option --${key} for ${name}`);
    if (!value) throw new Error(`Option --${key} requires a value`);
  }
}

function runAuditCommand([sub, ...args], flags, dir) {
  const usage = Object.hasOwn(AUDIT_USAGE, sub ?? '') ? AUDIT_USAGE[sub] : null;
  if (!usage || args.length !== usage.args) {
    throw new Error(
      'Usage: daedalus goal audit <open [--max <N>] [--no-gh] | next [--json] | record <receipt.json> | packet [--json] [--public]> [--dir <repo>] [--file <audit.json>]',
    );
  }
  assertGoalFlags(usage, `goal audit ${sub}`, flags);
  const options = { dir, file: flags.file };
  switch (sub) {
    case 'open': {
      const res = openAudit(dir, {
        ledger: flags.ledger, out: flags.out, loop: flags.loop, max: flags.max, gh: flags['no-gh'] !== true,
      });
      for (const w of res.warnings) console.error(`warning: ${w}`);
      const { state } = res;
      console.log(`Opened audit loop ${state.loop} at ${state.sha.slice(0, 12)} -> ${res.path}`);
      console.log(`  scope: ${state.scope.cards.length} cards, ${state.scope.gates.length} gates, ${state.contract_edits.length} contract edits since base, budget ${state.max}`);
      console.log(`  next: run \`daedalus goal audit next${flags.out || flags.ledger ? ` --file '${res.path.replaceAll("'", `'\\''`)}'` : ''}\``);
      return;
    }
    case 'next': {
      const res = nextAudit(options);
      console.log(flags.json ? JSON.stringify(res, null, 2) : formatAuditNext(res));
      return;
    }
    case 'record':
      console.log(formatRecord(recordAudit(args[0], options)));
      return;
    case 'packet': {
      const res = packetAudit({ ...options, public: flags.public === true, blocklist: flags.blocklist });
      if (res.private_lines) {
        console.error('warning: this packet holds private text, keep it outside git');
      }
      console.log(flags.json ? JSON.stringify(res, null, 2) : formatPacket(res).trimEnd());
    }
  }
}

function runGoalCommand([sub, ...args], flags, dir) {
  if (sub !== 'audit') assertGoalArgs(sub, args, flags);
  const options = { ledger: flags.ledger, gh: flags.gh === true };
  const warn = (warnings = []) => {
    for (const w of warnings) console.error(`warning: ${w}`);
  };
  try {
    switch (sub) {
      case 'audit':
        runAuditCommand(args, flags, dir);
        return;
      case 'init': {
        const res = initGoal(dir, {
          ...options, milestone: flags.milestone, force: flags.force === true, allowStaleHead: flags['allow-stale-head'] === true,
        });
        warn(res.warnings);
        console.log(`Seeded ${res.cards} cards of milestone "${res.milestone}" at base ${res.base.slice(0, 12)} -> ${res.path}`);
        if (res.backup) console.log(`  backup: ${res.backup}`);
        console.log('  next: give each card do, move or external, add tracks and gates, then run `daedalus goal check`');
        return;
      }
      case 'archive': {
        const res = archiveGoal(dir, { ledger: flags.ledger, label: flags.label });
        console.log(`Archived goal ledger -> ${res.archived}`);
        console.log('  next: run `daedalus goal init --milestone <id>`');
        return;
      }
      case 'check': {
        const res = checkGoal(dir, { ...options, final: flags.final === true });
        warn(res.warnings);
        console.log(formatGoalCheck(res));
        return;
      }
      case 'next': {
        const res = nextTracks(dir, options);
        warn(res.warnings);
        console.log(flags.json ? JSON.stringify(res, null, 2) : formatNext(res));
        return;
      }
      case 'brief':
        console.log(renderGoalBrief(args[0], { ...options, root: dir, blocklist: flags.blocklist }));
    }
  } catch (err) {
    warn(err.warnings);
    throw err;
  }
}

async function main() {
  // qa parses its own options, so a mistyped flag fails instead of being ignored.
  if (process.argv[2] === 'qa') {
    process.exitCode = await runQaCommand(process.argv.slice(3));
    return;
  }
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];

  if (flags.version) {
    console.log(PKG.version);
    return;
  }
  if (!cmd || cmd === 'help' || flags.help) {
    console.log(HELP_TEXT.trimEnd());
    return;
  }

  const dir = flags.dir ?? process.cwd();

  switch (cmd) {
    case 'init': {
      const result = initDesignMap(dir, {
        name: flags.name,
        repo: flags.repo,
        workspace: flags.workspace,
        force: Boolean(flags.force),
      });
      console.log(`Initialized .design-map/ for "${result.projectId}" (workspace: ${result.workspace})`);
      if (result.created.length) console.log(`  created: ${result.created.join(', ')}`);
      if (result.overwritten.length) console.log(`  overwritten: ${result.overwritten.join(', ')}`);
      if (result.skipped.length) console.log(`  skipped (already exists): ${result.skipped.join(', ')}`);
      console.log('  next: paste the AGENTS.md snippet from .design-map/POLICY.md and run `daedalus check`');
      return;
    }
    case 'check': {
      const summary = checkDesignMap(dir, {
        checkDoc: Boolean(flags['check-doc']),
        docPath: flags.doc ?? 'docs/DESIGN-MAP.md',
      });
      const parts = [
        `[${summary.project}] OK`,
        `modules ${summary.engines}`,
        `mechanisms ${summary.mechanisms}`,
        `pillars ${summary.pillars}`,
        `evidence ${summary.evidence}`,
        `decisions ${summary.decisions}`,
      ];
      if (summary.workspaceMembers > 0) parts.push(`cargo crates ${summary.workspaceMembers}`);
      if (summary.proofCommits > 0) parts.push(`proof commits ${summary.proofCommits}`);
      if (summary.qaFeatures !== undefined) parts.push(`qa features ${summary.qaFeatures}`, `qa scenarios ${summary.qaScenarios}`);
      if (summary.docChecked) parts.push('doc synced');
      console.log(parts.join(' · '));
      return;
    }
    case 'brief': {
      const itemId = positional[1];
      if (flags.list || !itemId) {
        console.log(listSummary(dir));
        return;
      }
      const format = flags.agent ? 'agent' : 'issue';
      console.log(renderBrief(itemId, { root: dir, format }));
      return;
    }
    case 'issue': {
      const sub = positional[1];
      if (sub !== 'open' || !positional[2]) {
        throw new Error(
          'Usage: daedalus issue open <id> [--dir <path>] [--dry-run] [--doc <path>] [--title <title>] [--milestone <title>]',
        );
      }
      const res = openIssue(positional[2], {
        root: dir,
        dryRun: Boolean(flags['dry-run']),
        docPath: flags.doc ?? 'docs/DESIGN-MAP.md',
        title: flags.title,
        milestone: flags.milestone,
        defaultIssueLanguage: 'en',
      });
      if (res.status === 'existing') {
        console.log(`Already linked (${res.id}): ${res.urls.join(', ')}`);
      } else if (res.status === 'dry_run') {
        console.log(`Repo: ${res.repo}\nTitle: ${res.title}`);
        if (res.milestone) {
          console.log(`Milestone: ${res.milestone}`);
        } else if (res.milestoneRef) {
          console.log(`Milestone: ${res.milestoneRef} (auto, resolved on create)`);
        }
        console.log(`\n${res.body}`);
      } else {
        console.log(`Opened #${res.issue} for ${res.id} -> ${res.url}`);
        if (res.milestone) console.log(`  GitHub milestone: ${res.milestone}`);
        if (res.milestone === null) console.log('  Warning: no matching open GitHub milestone. The issue has no milestone.');
        console.log(`  linked in .design-map/map.json${res.docSynced ? ' (doc synced)' : ''}`);
      }
      return;
    }
    case 'build': {
      checkDesignMap(dir, { checkDoc: false });
      const result = buildSite(dir, {
        outDir: flags.out,
        writeDoc: Boolean(flags['write-doc']),
        docPath: flags.doc ?? 'docs/DESIGN-MAP.md',
      });
      console.log(`Built viewer (${result.itemCount} items · ${result.decisionCount} decisions) -> ${result.outDir}`);
      if (result.docWritten) console.log(`Generated doc -> ${result.docPath}`);
      return;
    }
    case 'project': {
      const sub = positional[1];
      switch (sub) {
        case 'add': {
          const repoDir = positional[2];
          if (!repoDir) {
            throw new Error('Usage: daedalus project add <repo-dir> [--data <dir>] [--id <id>] [--name <name>]');
          }
          const result = addProject({
            dataDir: flags.data,
            dir: repoDir,
            id: flags.id,
            name: flags.name,
          });
          console.log(
            `${result.updated ? 'Updated' : 'Added'} project "${result.project.id}" (${result.project.name}) -> ${result.project.dir}`,
          );
          console.log(`  dialogues: ${result.project.dialogue_dir}`);
          return;
        }
        case 'list': {
          const projects = listProjects(flags.data);
          if (!projects.length) {
            console.log('No projects registered. Add one with `daedalus project add <repo-dir>`.');
            return;
          }
          for (const p of projects) {
            console.log([p.id, p.name, p.repo || '-', p.dir].join('\t'));
          }
          return;
        }
        case 'remove': {
          const id = positional[2];
          if (!id) {
            throw new Error('Usage: daedalus project remove <id> [--data <dir>]');
          }
          const result = removeProject({ dataDir: flags.data, id });
          console.log(
            `Removed project "${result.removed.id}" (${result.removed.name}). Private dialogues preserved at ${result.removed.dialogue_dir}`,
          );
          return;
        }
        default:
          throw new Error('Usage: daedalus project <add|list|remove> ...');
      }
    }
    case 'draft': {
      const draft = await updateDraft(positional[1], {
        hub: flags.hub, project: flags.project, dir,
        baseCommit: flags['base-commit'], note: flags.note,
      });
      const status = positional[1] === 'clear' ? 'Cleared draft' : draft ? 'Pushed draft' : 'Already on main';
      console.log(`${status} for "${flags.project}"`);
      return;
    }
    case 'goal': {
      runGoalCommand(positional.slice(1), flags, dir);
      return;
    }
    case 'qa':
      throw new Error('Put options after the subcommand: daedalus qa <command> [options]');
    case 'serve': {
      const host = flags.host ?? process.env.HOST ?? '127.0.0.1';
      const rawPort = flags.port ?? process.env.PORT ?? '8796';
      const port = Number(rawPort);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port "${rawPort}": expected integer 0..65535`);
      }
      const running = await startServer({ dataDir: flags.data, host, port });
      console.log(`design-map hub listening on ${running.url} (data: ${running.dataDir})`);

      let closing = false;
      const shutdown = () => {
        if (closing) return;
        closing = true;
        running.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      return;
    }
    default:
      throw new Error(`Unknown command "${cmd}". Run \`daedalus --help\` for usage.`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
