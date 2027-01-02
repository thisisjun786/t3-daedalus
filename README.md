# t3-daedalus (Daedalus for T3)

**The blueprint and wings for Icarus — T3 Code edition.**

> **Edition note:** `thisisjun786/t3-daedalus` is the active standalone **Daedalus for T3 Code** harness (CLI commands stay `daedalus`, `ddl`, and `design-map`). When the LINA / **Larnax**-integrated edition becomes canonical, this repository serves as the T3 Code bridge and reference implementation.

`t3-daedalus` is the unified, zero-dependency engineering harness combining:
1. **Executable Design Map & Goal Ledger CLI** (`daedalus`, `ddl`, `design-map` compat alias) — strict `.design-map/` drift & git-commit proof checker, hardened milestone `goal` ledger engine, anti-shallow brief compiler, self-hosted 2-tab multi-project web hub, and 7 SHA-pinned reusable GitHub Actions workflows.
2. **46 Cross-Runtime Agent Skills** — 4 cognitive entry doors (`fw`, `fu`, `fg`, `fc`) on a 3-step intensity dial (default, `+ sw` aggressive swarm, `+ u` manual-only Ultra doors `fwu`, `fuu`, `fgu`, `fcu`) plus `+ vs` opt-in blind arena, routing **38 shared primitives** adapted from **xQc prompting loops**, **Paperthin verification skills**, and **Lauren Tan's pstack engineering kit** (25 principles + 19 T3-adapted playbooks), plus `harden`, Design-Map-gated `goal-ledger`, multi-pass `drift-audit`, and product-entry `feature-qa`.

## Architecture

```text
t3-daedalus/
├── bin/               daedalus.mjs · design-map.mjs (compat shim)
├── src/               Zero-dep Node >=22 ESM engine (schema, check, goal, audit, brief, build, issue, hub, ci-kit)
├── tests/             Node built-in test runner (`npm test`)
├── skills/
│   ├── doors/         fw · fu · fg · fc (4 entry points, each with sw and vs suffixes)
│   │                  fwu · fuu · fgu · fcu (4 manual-only Ultra doors)
│   └── primitives/    38 shared skills in an acyclic DAG (including devkit, harden, goal-ledger, drift-audit, feature-qa)
├── scripts/gates/     Strict skill & repo contract gate (`npm run check`)
├── .github/workflows/ Reusable CI kit (7 hardened workflows) + repo CI
├── deploy/            Hardened non-root Docker hub & systemd auto-sync scripts
└── install.sh         Installs all 46 skills across local runtimes (+ optional CLI symlinks)
```

## Quick Start

```sh
# 1. Verify all 46 skills + run full Node test suite
npm run check && npm test

# 2. Install all 46 skills across local runtimes (and link daedalus/ddl/design-map into ~/.local/bin)
./install.sh --with-cli

#    Installed copies carry a `.daedalus-managed` marker. `./install.sh --uninstall` and the cleanup of
#    retired skill names remove only directories the installer created, and skip everything else with a notice.

# 3. Initialize & validate a repository's Design Map
daedalus init
daedalus check

# 4. Run a Design-Map-gated milestone Goal Ledger (ledger always stored OUTSIDE git)
git pull --ff-only                       # never lock or check a stale HEAD
daedalus goal init --milestone first-release
# Edit the generated ledger file outside git to classify each card (do | move | external) and define tracks
daedalus goal check --gh
daedalus goal next --gh
daedalus goal brief <track-id>
daedalus goal check --final --gh
# Next cycle, or after renaming cards: archive the old ledger, then lock a new one
daedalus goal archive
daedalus goal init --milestone <next-id> # --force also saves an archive backup before replacing

# 5. Audit drift at a checkpoint (read-only, state stored OUTSIDE git)
daedalus goal audit open --max 10
daedalus goal audit next --json          # seats and briefs for the next wave
daedalus goal audit record receipt.json  # one file per pass, adjudication, refill or settlement
daedalus goal audit packet
```

`daedalus goal check --gh` also surfaces the repository's `delete_branch_on_merge` setting. When it is off, merged PR branches pile up unless each PR session deletes its own.

## The 4 Doors (`skills/doors/`)

| Door | Suffixes | Role | Read-only |
| :--- | :--- | :--- | :---: |
| **[fw](skills/doors/fw/SKILL.md)** | `fwsw`, `fwvs` | Inspect real source and explain how or why plainly | Yes |
| **[fu](skills/doors/fu/SKILL.md)** | `fusw`, `fuvs` | Decode messy slop, sharpen depth, and lock specs or milestone ledgers | Yes |
| **[fg](skills/doors/fg/SKILL.md)** | `fgsw`, `fgvs` | Cook, apply devkit playbooks, swarm across T3 models, harden, verify delivery | |
| **[fc](skills/doors/fc/SKILL.md)** | `fcsw`, `fcvs` | Verify real artifacts, interrogate with repros, run blunt verdicts | Yes |

### The 3-Step Intensity Dial

The door says what kind of work you want. The dial says how hard to go at it.

| Step | Research | Clarify, design | Execute | Audit | What changes |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **1. Default** | `fw` | `fu` | `fg` | `fc` | Tiny tasks are done directly. Bigger ones get a few local subagents when that helps |
| **2. `+ sw`** | `fwsw` | `fusw` | `fgsw` | `fcsw` | An aggressive swarm of subagents across your local and linked remote machines, for deeper and wider coverage |
| **3. `+ u`** (manual only) | `fwu` | `fuu` | `fgu` | `fcu` | The same wide coverage plus extreme process rigor: primary sources, Hunter and Refuter pairs, real repros, pass/fail closure |
| **`+ vs`** (separate, opt-in) | `fwvs` | `fuvs` | `fgvs` | `fcvs` | A blind head-to-head between independent candidates |

Where `sw` work shows up:

- **Read-only sweeps and single PRs** (`fwsw`, `fusw`, `fcsw`, or `fgsw` on one PR) run inside the session you are in, so your sidebar stays clean. Separate read-only sessions open only when you ask for interactive threads.
- **Two or more independent PRs** each get their own top-level worktree session, and each session can run its own subagents.

### Ultra Doors (Manual Only)

Step 3 of the dial, for the rare job that needs a stricter process: deeper extraction from real sources, independent refutation of every claim, and a clear finish. Ultra does not mean a bigger model or higher effort. Agents never start these or suggest them: they run only when you type the name.

| Door | What it adds | Closes with | Read-only |
| :--- | :--- | :--- | :---: |
| **[fwu](skills/doors/fwu/SKILL.md)** | Zone-by-zone anatomy of a codebase or system, Hunter and Refuter cross-checks, runtime probes | A decision-ready verdict, split into verified, refuted, and unverified | Yes |
| **[fuu](skills/doors/fuu/SKILL.md)** | Domain rules from source, outside references, competing options, probes aimed at the weakest premise | A locked spec with pass/fail criteria and explicit cuts | Yes |
| **[fgu](skills/doors/fgu/SKILL.md)** | Bones-first build, product-entry QA, live-use interrogation, blind refutation, scoped hardening | Pass/fail proof for every done check | |
| **[fcu](skills/doors/fcu/SKILL.md)** | Full-codebase audit with real repros, then re-checks of only what the fixes touched | File-disjoint PR fix clusters, solid areas, and unverified boundaries | Yes |

`fwu`, `fuu`, and `fgu` use the same model routing as the ordinary doors. Only `fcu` can add an optional Fable Ultracode lane, for read-only verification and only with more than 5% of the weekly Fable quota left. If you ask for Fable and the quota is too low, it stops and tells you.

### Two-Sided Smart Routing

The doors behave differently depending on who is talking to them.

1. **Front-End Reception (you to a door or coordinator):** New features, large or multi-PR work, vague requests, and direction shifts get one short confirmation before work fans out. It restates your goal, sets a 5-part contract (`Goal`, `Done Check`, `Proof`, `Known Facts`, `Constraints`), and maps your words to domain terms with plain meanings. Trivial edits, plain questions, and already-confirmed follow-ups skip it.
2. **Back-End Firepower Dispatch (coordinator to team-lead or worker):** Workers receive the same 5-part contract as a specialist brief, without the conversation or any unverified guesses. Every execute session keeps one floor (full strength, root-cause fixes, real proof, only the matched playbook), plus a mix chosen by task shape:

| Task shape | Added firepower |
| :--- | :--- |
| New features, prototypes, new UI, creative exploration | `cook`: bones first, runnable prototypes over prose plans |
| Speeding up or hardening a core engine or hot path, trailing post-merge lane | `harden` + `benchmark-checklist`, never mixed with new features |
| Bug fixes anywhere, ordinary refactors, screen-matching migrations, docs, ops | The floor and the matched `devkit` playbook only |
| Read-only research, root cause, blind audit | Symptom-only blind brief with hunches removed |

Full rules: [`decode`](skills/primitives/decode/SKILL.md) for reception and [`swarm` routing](skills/primitives/swarm/references/routing.md) for dispatch.

## The 38 Shared Primitives (`skills/primitives/`)

- **Swarm, Arena & Milestone Orchestration:** [`swarm`](skills/primitives/swarm/SKILL.md), [`goal-ledger`](skills/primitives/goal-ledger/SKILL.md) (Design-Map-gated milestone cycle & `/goal` wave driver; refuses to run without `.design-map/`), [`drift-audit`](skills/primitives/drift-audit/SKILL.md) (read-only multi-pass drift audit that stops on evidence and hands back one Drift Packet), [`feature-qa`](skills/primitives/feature-qa/SKILL.md) (feature map plus 2-layer QA through real product entry points, in repos that opt in), [`fre`](skills/primitives/fre/SKILL.md) (reverse engineering on the uncensored lane via externally installed REA `reverse-engineer-anything`), [`arena`](skills/primitives/arena/SKILL.md)
- **Engineering Devkit & Hardening:** [`devkit`](skills/primitives/devkit/SKILL.md) ([25 principles](skills/primitives/devkit/references/principles.md) + [19 T3 playbooks](skills/primitives/devkit/references/playbooks.md)), [`harden`](skills/primitives/harden/SKILL.md) (profiled speedup, safe code deletion, past bug fixes -> property tests, implicit invariants + concurrency/TOCTOU self-attack, prose-to-code enforcement), [`architect`](skills/primitives/architect/SKILL.md), [`tdd`](skills/primitives/tdd/SKILL.md), [`figure-it-out`](skills/primitives/figure-it-out/SKILL.md), [`show-me-your-work`](skills/primitives/show-me-your-work/SKILL.md)
- **Intent, Framing & Scope:** [`decode`](skills/primitives/decode/SKILL.md), [`sharpen`](skills/primitives/sharpen/SKILL.md), [`reframe`](skills/primitives/reframe/SKILL.md), [`readback`](skills/primitives/readback/SKILL.md), [`aim`](skills/primitives/aim/SKILL.md), [`trim`](skills/primitives/trim/SKILL.md)
- **Build, Clean & Learn:** [`cook`](skills/primitives/cook/SKILL.md), [`fullsend`](skills/primitives/fullsend/SKILL.md), [`clean-v0`](skills/primitives/clean-v0/SKILL.md), [`debloat`](skills/primitives/debloat/SKILL.md), [`backprop`](skills/primitives/backprop/SKILL.md)
- **Investigate, Verify & Critique:** [`why`](skills/primitives/why/SKILL.md), [`teach`](skills/primitives/teach/SKILL.md), [`factcheck`](skills/primitives/factcheck/SKILL.md), [`multiview`](skills/primitives/multiview/SKILL.md), [`blast-radius`](skills/primitives/blast-radius/SKILL.md), [`interrogate`](skills/primitives/interrogate/SKILL.md), [`benchmark-checklist`](skills/primitives/benchmark-checklist/SKILL.md), [`verdict`](skills/primitives/verdict/SKILL.md), [`aura`](skills/primitives/aura/SKILL.md), [`narrate`](skills/primitives/narrate/SKILL.md), [`redteam`](skills/primitives/redteam/SKILL.md), [`coldread`](skills/primitives/coldread/SKILL.md), [`demock`](skills/primitives/demock/SKILL.md), [`evalcheck`](skills/primitives/evalcheck/SKILL.md), [`adjudicate`](skills/primitives/adjudicate/SKILL.md)

## CLI Reference (`daedalus` / `ddl` / `design-map`)

```text
daedalus init     [--dir <path>] [--name <name>] [--repo <owner/repo>] [--workspace cargo|npm|none] [--force]
daedalus check    [--dir <path>] [--check-doc] [--doc <path>]
daedalus brief    [id] [--dir <path>] [--list] [--agent | --issue]
daedalus issue    open <id> [--dir <path>] [--dry-run] [--doc <path>] [--title <title>] [--milestone <title>]
daedalus build    [--dir <path>] [--out <dir>] [--write-doc] [--doc <path>]
daedalus goal     init --milestone <id> [--dir <path>] [--ledger <path>] [--force]
daedalus goal     check [--dir <path>] [--ledger <path>] [--final] [--gh]
daedalus goal     archive [--dir <path>] [--ledger <path>]
daedalus goal     next [--dir <path>] [--ledger <path>] [--gh] [--json]
daedalus goal     brief <track-id> [--dir <path>] [--ledger <path>] [--blocklist <path>]
daedalus goal     audit open [--dir <path>] [--ledger <path>] [--out <path>] [--loop <id>] [--max <N>] [--no-gh]
daedalus goal     audit next [--dir <path>] [--file <audit.json>] [--json]
daedalus goal     audit record <receipt.json> [--dir <path>] [--file <audit.json>]
daedalus goal     audit packet [--dir <path>] [--file <audit.json>] [--json] [--public] [--blocklist <path>]
daedalus project  add|list|remove ... [--data <dir>]
daedalus draft    push|clear --hub <url> --project <id> [--dir <repo>]
daedalus serve    [--data <dir>] [--host 127.0.0.1] [--port 8796]
```

## Feature Map & Product-Entry QA (`daedalus qa`)

An opt-in layer for repositories that want each user-facing card proven through the shipped product, not only through unit tests. It switches on when `.design-map/qa/config.json` exists, and the [`feature-qa`](skills/primitives/feature-qa/SKILL.md) skill drives it in two layers:

1. **Deterministic Regression Matrix:** declared scenarios lock the known contract and rerun through the CLI.
2. **Live-Use Interrogation:** an agent gives the product real, unscripted tasks and inspects outcomes, stored state, cost, defaults, and status readouts, because "exited 0 and replied" is not a pass. Every confirmed finding becomes a permanent check in layer 1 ([protocol](skills/primitives/feature-qa/references/live-interrogation.md)).

How layer 1 works:

- **Feature map:** `.design-map/qa/features/<id>.json` links each feature to its real entry points, its cards, and the observable proof of success ([authoring guide](skills/primitives/feature-qa/references/feature-map.md)).
- **Pull requests:** only affected offline scenarios, core smoke, and prior failures run, with no model cost. Lanes that need a real OS or hardware are proven with signed receipts.
- **Checkpoints:** the full offline suite runs.
- **Releases:** a capped set of `live` and `manual` core journeys runs too.

| Command | Job |
| :--- | :--- |
| `daedalus qa init` | Adopt QA in a repository, or create a signing key outside git |
| `daedalus qa init --with-ci` | Also scaffold the two SHA-pinned CI caller workflows |
| `daedalus qa due` | List the scenarios a change affects, and any weakened QA contract |
| `daedalus qa matrix` | Print the feature-to-scenario table |
| `daedalus qa run` | Run scenarios and classify them as `PASS`, `FAIL`, `BLOCKED`, `GAP`, or `CLOSED`, with an optional signed receipt |
| `daedalus qa verify` | Check signed receipts for a commit against the signers its base commit trusts |

In CI, `reusable-qa-gate.yml` is called twice: `mode: offline` from a `pull_request` workflow runs the affected scenarios of a CI lane, and `mode: proof` from a `pull_request_target` workflow verifies signed receipts without ever checking out the pull request.

`daedalus qa init --with-ci` writes both callers, `.github/workflows/qa-offline.yml` (one job per CI lane) and `.github/workflows/qa-proof.yml`. It also works on a repository that already adopted QA. For a project in a subdirectory, the files go to the git root with `working_directory` set. If several projects share one repository, add a job for each further project by hand. Existing workflow files are kept and reported as skipped unless you add `--force`, which never touches the QA contract. Uncomment `setup_cmd` in `qa-offline.yml` if the lane needs the product installed first. Once both workflows are on the default branch, require the `qa-offline / QA Offline` and `qa-proof / QA Proof` checks.

## Reusable CI Kit

All 7 hardened reusable GitHub Actions workflows live under `.github/workflows/` (`reusable-lint-workflows.yml`, `reusable-design-map.yml`, `reusable-verify-card.yml`, `reusable-review-gate.yml`, `reusable-scope-canary.yml`, `reusable-auto-revert.yml`, `reusable-qa-gate.yml`) and are pinned to 40-char commit SHAs with `permissions: {}` and `persist-credentials: false`.

## Always-On Global Rules per Runtime

`rules/AGENTS.md` holds the always-on rules template:
- **Claude Code:** `~/.claude/CLAUDE.md`
- **Codex:** `~/.codex/AGENTS.md`
- **Antigravity (Gemini):** Global plugin at `~/.gemini/config/plugins/<plugin-name>/{plugin.json,rules/AGENTS.md}` registered in T3's `plugins.json`.
- **Cursor / Grok Build:** `~/.cursor/rules/work-guidelines.mdc` (`alwaysApply: true`).

## Credits & License

MIT. Adapted from [`lucifertrj/xqcstack`](https://github.com/lucifertrj/xqcstack) (MIT), [`LilMGenius/paperthin`](https://github.com/LilMGenius/paperthin) (MIT), and Lauren Tan's [`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack) (MIT). The `fre` primitive depends on the externally installed [`morluto/rea`](https://github.com/morluto/rea) skill (MIT, not vendored here). See [NOTICE](./NOTICE) and [LICENSE](./LICENSE).
