import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { checkLoadedDesignMap, findGitRoot, probeGitRepo, runGit } from './check.mjs';
import { REUSABLE_WORKFLOW_PIN } from './init.mjs';
import { resolveOutsideGit } from './private-path.mjs';
import { formatVerify, verifyExitCode, verifyQa } from './qa-proof.mjs';
import { formatRun, runQa } from './qa-run.mjs';
import {
  DEFAULT_RELEASE_CAP,
  QA_CONFIG_PATH,
  QA_DIR,
  QA_FEATURES_DIR,
  QA_SLUG_RE,
  QA_VERSION,
  computeDue,
  formatDue,
  loadQa,
  parsePrior,
  renderQaMatrix,
  validateQa,
} from './qa.mjs';
import { DesignMapError, loadDesignMap, readJsonFile, writeFileAtomic } from './schema.mjs';

const USAGE = `Usage: daedalus qa <command> [options]

  init    [--with-ci [--force]] | --signer <id>  [--dir <repo>]
          Seed .design-map/qa/ and grandfather the currently verified cards.
          --with-ci also writes .github/workflows/qa-offline.yml and qa-proof.yml at the git root, keeping existing files.
          --force lets --with-ci overwrite those two workflows. It never touches the QA contract.
          --signer creates an Ed25519 key outside git and prints its public half.
  due     --base <ref> [--head <ref>] [--prior <file>] [--json] [--strict] [--dir <repo>]
          Select the offline scenarios a change makes due. Exits 1 on a contract regression (always strict).
  matrix  [--out <file>] [--dir <repo>]
          Print or write the Markdown feature-to-scenario matrix.
  run     --base <ref> | --scope <due|full|release>  [--lane <id>] [--head <ref>] [--prior <file>]
          [--sign <signer-id> [--key <path>] [--publish]] [--authorize-live] [--out <file>] [--json] [--dir <repo>]
          Run scenarios at HEAD and classify them. Exits 1 unless every verdict is PASS or GAP.
          due and full run the offline tier only. release adds the capped core live and manual scenarios,
          and refuses to start a live one without --authorize-live.
          --sign stores an Ed25519 receipt outside git, and --publish posts it on the commit.
  verify  --base <sha> [--head <sha>] [--lane <id>] [--receipts <dir>] [--gh] [--repo <owner/name>] [--json] [--dir <repo>]
          Check signed receipts for the due signed lanes, trusting only the signers in the base commit.
          Exits 0 when satisfied, 1 when blocked, and 2 while a receipt is missing.`;

const GLOBAL_PATH_CANDIDATES = [
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
  'Cargo.toml', 'Cargo.lock', 'pyproject.toml', 'go.mod', 'go.sum',
];

const FEATURES_README = `# QA features

One JSON file per user-facing feature, named \`<feature-id>.json\`. Scenario IDs are unique across all files.

\`\`\`json
{
  "name": "Sign in",
  "reach": ["app login"],
  "scenarios": [
    {
      "id": "sign-in.happy-path",
      "title": "A valid account reaches the dashboard",
      "cards": ["engine/card-id"],
      "entry": "cli",
      "tier": "offline",
      "lane": "offline",
      "core": true,
      "input": { "args": ["login"] },
      "expect": "The dashboard names the signed-in account, and exactly one session is stored for it"
    }
  ]
}
\`\`\`

A lane's \`runner\` command reads one JSON request on stdin and prints one JSON verdict per scenario and line on stdout.
Everything else belongs on stderr.

\`\`\`text
stdin   {"protocol":1,"sha":"...","lane":"offline","scenarios":[{"id","title","cards","entry","tier","input","expect","requires_engines"}]}
stdout  {"id":"sign-in.happy-path","outcome":"pass","exit":0,"observed":"dashboard for user@example.com, 1 session stored","engines_observed":[]}
\`\`\`

\`outcome\` is \`pass\`, \`fail\` or \`blocked\`. Extra output, a missing verdict, a timeout or a non-zero exit never counts as a pass.

A verified card needs at least one \`offline\` scenario and no open \`gap\`.
`;

const QA_GATE = `thisisjun786/t3-daedalus/.github/workflows/reusable-qa-gate.yml@${REUSABLE_WORKFLOW_PIN} # v0.4.0`;

/** Input for a project below the repository root, quoted so that any directory name stays a string. */
const directoryInput = (dir) => (dir ? `\n      working_directory: '${dir.replaceAll("'", "''")}'` : '');

/** One job per CI lane, because offline mode runs exactly one lane. */
function offlineWorkflow(lanes, dir) {
  return `name: QA Offline

on: pull_request

permissions: {}

jobs:
${lanes.map((lane) => `  qa-${lane}:
    permissions:
      contents: read
      actions: read # Reads the previous QA report of this pull request.
    uses: ${QA_GATE}
    with:
      mode: offline
      design_map_ref: ${REUSABLE_WORKFLOW_PIN}
      lane: '${lane}'${directoryInput(dir)}
      # Uncomment when the lane needs the product installed or built first.
      # setup_cmd: npm ci
`).join('\n')}`;
}

function proofWorkflow(dir) {
  return `name: QA Proof

# GitHub runs pull_request_target workflows from the default branch, so this check starts once this file is merged there
# and a pull request cannot edit it. That is safe here because mode proof only reads git objects and signed receipts:
# it never checks out or executes pull request code. Do not add jobs or steps that do.
on: pull_request_target # zizmor: ignore[dangerous-triggers] mode proof never checks out or executes pull request code

permissions: {}

jobs:
  qa-proof:
    # GitHub checks the permissions of every job in the called workflow, including the offline job this call skips.
    # Without actions: read the run fails at startup. The proof job itself only gets contents: read.
    permissions:
      contents: read
      actions: read
    uses: ${QA_GATE}
    with:
      mode: proof
      design_map_ref: ${REUSABLE_WORKFLOW_PIN}${directoryInput(dir)}
`;
}

function help() {
  console.log(USAGE);
  return 0;
}

function parse(args, options, command) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { ...options, dir: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, strict: true }));
  } catch (err) {
    throw new DesignMapError(`qa ${command}: ${err.message}`, { code: 'USAGE' });
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === '') throw new DesignMapError(`Option --${key} requires a value`, { code: 'USAGE' });
  }
  return { ...values, dir: resolve(values.dir ?? process.cwd()) };
}

/** The declared contract, or null. Throws when it is invalid. */
function loadValidQa(root, map) {
  const qa = loadQa(root);
  const errors = validateQa(qa, map);
  if (errors.length) {
    throw new DesignMapError(`QA contract is invalid:\n${errors.map((e) => `  - ${e}`).join('\n')}`, { code: 'VALIDATION_FAILED', issues: errors });
  }
  return qa;
}

/** Load a map that is valid apart from its QA contract. */
function loadValidMap(dir) {
  const loaded = loadDesignMap(dir);
  checkLoadedDesignMap({ ...loaded, qa: null }, { verifyGitCommits: false });
  return loaded;
}

export function initQa(dir, { withCi = false, force = false } = {}) {
  const { root, map } = loadValidMap(dir);
  const created = [];
  const skipped = [];
  const overwritten = [];
  const seed = (path, content, { overwrite = false } = {}) => {
    const existed = existsSync(resolve(root, path));
    if (existed && !overwrite) {
      skipped.push(path);
      return;
    }
    writeFileAtomic(resolve(root, path), content);
    (existed ? overwritten : created).push(path);
  };
  const config = {
    version: QA_VERSION,
    lanes: {
      offline: { proof: 'ci', runner: map.project.workspace === 'cargo' ? ['cargo', 'test'] : ['npm', 'test'], timeout_s: 600 },
      live: { proof: 'signed', runner: 'prompt' },
    },
    signers: [],
    global_paths: GLOBAL_PATH_CANDIDATES.filter((p) => existsSync(resolve(root, p))),
    release_cap: DEFAULT_RELEASE_CAP,
    grandfathered: map.items.filter((x) => x.status === 'verified' && x.qa_exempt === undefined).map((x) => x.id),
  };
  seed(QA_CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`);
  if (!existsSync(resolve(root, QA_FEATURES_DIR))) seed(`${QA_FEATURES_DIR}/README.md`, FEATURES_README);
  else skipped.push(QA_FEATURES_DIR);
  if (withCi) {
    // An adopted contract may have renamed its lanes, and its IDs go into YAML, so read them back validated.
    const { lanes } = loadValidQa(root, map).config;
    const ciLanes = Object.keys(lanes).filter((id) => lanes[id].proof === 'ci');
    // GitHub only reads workflows at the repository root, which can sit above a nested project.
    const repoRoot = findGitRoot(root) ?? root;
    const project = relative(repoRoot, root).split(sep).join('/');
    const workflow = (file) => relative(root, join(repoRoot, '.github/workflows', file)).split(sep).join('/');
    if (ciLanes.length) seed(workflow('qa-offline.yml'), offlineWorkflow(ciLanes, project), { overwrite: force });
    seed(workflow('qa-proof.yml'), proofWorkflow(project), { overwrite: force });
  }
  return { root, created, skipped, overwritten, grandfathered: created.includes(QA_CONFIG_PATH) ? config.grandfathered.length : null };
}

export function createSigner(dir, signer, { keyDir = join(homedir(), '.config/daedalus/qa-keys') } = {}) {
  if (!QA_SLUG_RE.test(signer)) throw new DesignMapError('--signer: expected a kebab-case ID', { code: 'USAGE' });
  const { root, map } = loadValidMap(dir);
  // Settle everything that can fail before the key exists, because a retry never overwrites it.
  const qa = loadValidQa(root, map);
  const declared = Object.entries(qa?.config.lanes ?? { live: { proof: 'signed' } });
  const signed = declared.filter(([, lane]) => lane.proof === 'signed');
  // Checkpoints and releases need receipts for CI lanes too, so a CI-only contract still has something to sign.
  const lanes = (signed.length ? signed : declared).map(([id]) => id);
  const path = resolveOutsideGit(join(keyDir, `${map.project.id}-${signer}.pem`), 'QA signing key', 'KEY_IN_REPO');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    // Exclusive create: never replace a key, and never follow a planted symlink.
    writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') throw new DesignMapError(`Refusing to overwrite an existing signing key: ${path}`, { code: 'KEY_EXISTS' });
    throw err;
  }
  return {
    path,
    signer: {
      id: signer,
      public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      lanes,
    },
  };
}

function runInit(args) {
  const flags = parse(args, { signer: { type: 'string' }, 'with-ci': { type: 'boolean' }, force: { type: 'boolean' } }, 'init');
  if (flags.help) return help();
  if (flags.force && !flags['with-ci']) throw new DesignMapError('qa init: --force only applies to --with-ci', { code: 'USAGE' });
  if (flags['with-ci'] && flags.signer !== undefined) {
    throw new DesignMapError('qa init: run --with-ci and --signer separately', { code: 'USAGE' });
  }
  if (flags.signer !== undefined) {
    const res = createSigner(flags.dir, flags.signer);
    console.error(`Private key (keep it secret) -> ${res.path}`);
    console.error(`Add this entry to signers in ${QA_CONFIG_PATH}:`);
    console.log(JSON.stringify(res.signer, null, 2));
    return 0;
  }
  const res = initQa(flags.dir, { withCi: flags['with-ci'], force: flags.force });
  console.log(res.created.some((p) => p.startsWith(QA_DIR)) ? 'Initialized the QA contract' : 'QA contract already present');
  if (res.created.length) console.log(`  created: ${res.created.join(', ')}`);
  if (res.overwritten.length) console.log(`  overwritten: ${res.overwritten.join(', ')}`);
  if (res.skipped.length) console.log(`  skipped (already exists): ${res.skipped.join(', ')}`);
  if (res.grandfathered !== null) console.log(`  grandfathered: ${res.grandfathered} verified cards (this list can only shrink)`);
  if (res.created.includes(QA_CONFIG_PATH) && !['Cargo.toml', 'package.json'].some((p) => existsSync(resolve(res.root, p)))) {
    console.log(`  next: set lanes.offline.runner in ${QA_CONFIG_PATH} to your project's test command (found no Cargo.toml or package.json)`);
  }
  return 0;
}

const readPrior = (path) => (path ? parsePrior(readJsonFile(resolve(path), '--prior file')) : []);

function runDue(args) {
  const flags = parse(args, {
    base: { type: 'string' }, head: { type: 'string' }, prior: { type: 'string' },
    json: { type: 'boolean' }, strict: { type: 'boolean' },
  }, 'due');
  if (flags.help) return help();
  if (!flags.base) throw new DesignMapError('qa due requires --base <ref>', { code: 'USAGE' });
  const prior = readPrior(flags.prior);
  const res = computeDue(flags.dir, { base: flags.base, head: flags.head, prior });
  if (!flags.head && probeGitRepo(flags.dir) === 'repo') {
    const status = runGit(flags.dir, ['status', '--porcelain']);
    if (!status.ok) throw new DesignMapError(`git status failed: ${status.stderr}`, { code: 'GIT_FAILED' });
    if (status.stdout) res.warnings.push('uncommitted changes are not included, because due compares commits');
  }
  for (const w of res.warnings) console.error(`warning: ${w}`);
  console.log(flags.json ? JSON.stringify(res, null, 2) : formatDue(res));
  return res.ok ? 0 : 1;
}

function runMatrix(args) {
  const flags = parse(args, { out: { type: 'string' } }, 'matrix');
  if (flags.help) return help();
  const { root, map } = loadValidMap(flags.dir);
  const qa = loadValidQa(root, map);
  if (!qa) throw new DesignMapError(`No ${QA_CONFIG_PATH}. Run \`daedalus qa init\` first`, { code: 'QA_NOT_ADOPTED' });
  const text = renderQaMatrix(qa, map);
  if (flags.out) {
    const path = resolve(root, flags.out);
    writeFileAtomic(path, text);
    console.log(`Generated QA matrix -> ${path}`);
  } else {
    console.log(text.trimEnd());
  }
  return 0;
}

async function runRun(args) {
  const text = { type: 'string' };
  const flag = { type: 'boolean' };
  const flags = parse(args, {
    scope: text, lane: text, base: text, head: text, prior: text, sign: text, key: text, out: text,
    publish: flag, 'authorize-live': flag, json: flag,
  }, 'run');
  if (flags.help) return help();
  const res = await runQa(flags.dir, {
    scope: flags.scope, lane: flags.lane, base: flags.base, head: flags.head, prior: readPrior(flags.prior),
    sign: flags.sign, key: flags.key, publish: flags.publish, authorizeLive: flags['authorize-live'],
  });
  for (const w of res.warnings) console.error(`warning: ${w}`);
  const report = JSON.stringify(res, null, 2);
  if (flags.out) writeFileAtomic(resolve(flags.out), `${report}\n`);
  console.log(flags.json ? report : formatRun(res));
  return res.ok ? 0 : 1;
}

function runVerify(args) {
  const text = { type: 'string' };
  const flags = parse(args, {
    base: text, head: text, lane: text, receipts: text, repo: text, gh: { type: 'boolean' }, json: { type: 'boolean' },
  }, 'verify');
  if (flags.help) return help();
  if (!flags.base) throw new DesignMapError('qa verify requires --base <sha>', { code: 'USAGE' });
  const res = verifyQa(flags.dir, flags);
  console.log(flags.json ? JSON.stringify(res, null, 2) : formatVerify(res));
  return verifyExitCode(res);
}

/** Run `daedalus qa <args>` and return the exit code. */
export async function runQaCommand([sub, ...args]) {
  if ([undefined, 'help', '-h', '--help'].includes(sub)) {
    console.log(USAGE);
    return sub === undefined ? 2 : 0;
  }
  switch (sub) {
    case 'init': return runInit(args);
    case 'due': return runDue(args);
    case 'matrix': return runMatrix(args);
    case 'run': return runRun(args);
    case 'verify': return runVerify(args);
    default:
      console.error(`Unknown qa command "${sub}".\n\n${USAGE}`);
      return 2;
  }
}
