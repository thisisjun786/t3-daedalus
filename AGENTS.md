# t3-daedalus (Daedalus for T3) Authoring Guide

`t3-daedalus` (`thisisjun786/t3-daedalus`) is the active **Daedalus for T3 Code** unified engineering harness (ahead of the canonical LINA / **Larnax**-integrated edition; CLI commands stay `daedalus`, `ddl`, and `design-map`). It combines:
1. **Four cognitive entry doors** (`fw`, `fu`, `fg`, `fc`) on a **3-step intensity dial**: default, `+ sw` (aggressive swarm across local and linked hosts), and `+ u` (**four manual-only Ultra doors** `fwu`, `fuu`, `fgu`, `fcu`), plus the `+ vs` opt-in blind arena, routing **38 shared, door-agnostic primitives** (46 skills total, including `devkit` with 25 principles + 19 T3 playbooks, `harden`, `goal-ledger`, `drift-audit`, and `feature-qa`).
2. **Executable Design Map & Goal Ledger CLI** (`daedalus`, `ddl`, and `design-map` compatibility alias — zero-dependency Node.js `>=22` ESM): drift checker, real git commit proof verification, anti-shallow brief compiler, hardened `goal` ledger engine, multi-pass `goal audit` drift loop, self-hosted multi-project web hub, and reusable GitHub Actions CI kit.

## Layout

```text
bin/              CLI entrypoints (daedalus.mjs, design-map.mjs compatibility shim)
src/              Zero-dep Node >=22 ESM engine (schema, check, goal, audit, brief, build, issue, hub, ci-kit)
tests/            Node test suite (`npm test`)
skills/
├── doors/        4 cognitive entry points (fw, fu, fg, fc) + 4 manual-only Ultra doors (fwu, fuu, fgu, fcu)
└── primitives/   38 shared skills callable by any door in an acyclic DAG (including devkit with 25 principles + 19 playbooks, harden, goal-ledger, drift-audit, feature-qa)
scripts/gates/    Repository & skill contract gate (`npm run check`)
.github/workflows/ Reusable CI kit + repository CI
deploy/           Hardened Docker & auto-sync scripts for the multi-project hub
rules/            Always-on global rules template
```

Every skill directory contains:
- `SKILL.md`
- `agents/openai.yaml`
- Optional `references/` and `scripts/` local to that skill only (never `../` links into another skill).

## SKILL.md Format

```markdown
---
name: <kebab-name>
description: "<quoted single string, <= 800 chars, no angle brackets>"
# disable-model-invocation: true   (only for user-invoked skills)
---

<one line: what the skill does>

## Goal
## Workflow
## Rules
## Verification
```

Rules enforced by `npm run check` and `npm test`:
1. Frontmatter parses safely across YAML 1.1 (Codex) and YAML 1.2 (Claude): always quote `description`, never use `<` or `>`, and use only allowed keys (`name`, `description`, `license`, `allowed-tools`, `metadata`, `disable-model-invocation`).
2. `name` matches the directory name (kebab-case, <= 64 chars) and is unique across all groups.
3. Model-invoked descriptions state when to use the skill within the first 150 characters (`WHEN_WINDOW`).
4. Every skill ships `agents/openai.yaml` with `display_name === name`, `short_description` of 25 to 64 characters, `default_prompt` containing `$<name>`, and `policy.allow_implicit_invocation: false` paired 1:1 with `disable-model-invocation: true`.
5. Every `SKILL.md` contains `## Goal`, `## Workflow`, `## Rules`, and `## Verification`, with no `../` links, no `[TODO:` placeholders, and no em dashes.
6. Calls across `## Workflow` form an acyclic graph and never target a user-invoked skill or an unshipped skill.
7. Skills may depend on externally installed skills declared in frontmatter as `metadata: "requires=<kebab-name>"` (for example `fre` requires REA's `reverse-engineer-anything`).
8. The Ultra doors (`fwu`, `fuu`, `fgu`, `fcu`) stay user-invoked only and mean a stricter process on top of the `sw` fan-out, not higher model effort. No other skill may mention them. The Fable Ultracode lane appears only in `fcu`, for read-only verification.
9. Read-only `sw` work (`fwsw`, `fusw`, `fcsw`) fans out as async `delegate_task` subagents inside the current session. Dedicated top-level sessions are for 2+ independent PRs, PRs launched by an appointed control tower, or an explicit user request. Keep the doors, `swarm`, `rules/AGENTS.md`, and `README.md` in agreement on this.
10. Public-repo hygiene: never commit private hostnames, local paths, `t3-thread://` links, or private goal ledgers inside git repositories.

## Attribution

Keep upstream MIT credits accurate in [NOTICE](./NOTICE). Never strip attribution when adapting upstream skills, principles, playbooks, or scripts.
