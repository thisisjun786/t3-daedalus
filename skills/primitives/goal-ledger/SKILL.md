---
name: goal-ledger
description: "Use when running a Design-Map-driven milestone cycle or /goal loop: midpoint reality check, re-dialogue, locking a private goal ledger outside git, driving wave PRs with daedalus goal next/brief, and scoring pass/fail exit gates. Refuses to run on repositories without .design-map/."
---

Drive a closed-loop milestone cycle anchored to `.design-map/` using executable `daedalus goal` invariants instead of hand-written Markdown ledgers.

## Goal

Eliminate dropped milestone cards, stale hand-maintained ledgers, missing `Door / Playbook:` briefs, and public-repo leaks of private T3 links or hostnames. Every invariant is enforced by the `daedalus goal` CLI; this skill owns only the human judgment, re-dialogue, and wave coordination around it.

## Workflow

1. **Hard gate - require `.design-map/`:** Run `git pull --ff-only` on the coordinator checkout, then `daedalus check` (or `design-map check`), before anything else. If `.design-map/map.json` is missing, stop immediately, tell the user this workflow requires a Design Map, and suggest running `daedalus init` first. Never fall back to ad-hoc Markdown on repos without `.design-map/`.
2. **Midpoint reality audit (read-only):** When starting or re-entering a milestone cycle, Call the Skill tool with "swarm" in read-only mode to compare `.design-map/map.json`, `decisions.json`, open GitHub issues/PRs, and live code. Surface incomplete cards, broken assumptions, and stale open issues.
3. **Re-dialogue & scope lock:** Resolve surviving product, UX, or priority forks with the user (one question per turn), then run `git pull --ff-only` on the coordinator checkout and lock the private ledger outside git via `daedalus goal init --milestone <id>` (default `~/.local/share/t3-workflow/goals/<project>.json`). `init` refuses uncommitted `.design-map/` edits, and a `HEAD` behind or diverged from the default branch unless you pass `--allow-stale-head`. When an earlier cycle's ledger is still active, run `daedalus goal archive [--label <tag>]` first (`init --force` archives it automatically before replacing it). Classify every incomplete milestone card as exactly one of `do` (track IDs), `move` (target milestone), or `external` (reason), define track dependencies (`after`), `door`/`playbook`/`harden`, `writes`, and checkable exit `gates`.
4. **Validate before launching:** Run `git pull --ff-only`, then `daedalus goal check --gh`. Repeat the pull before every later `check` or `next`, because a control tower that commits no code falls behind as PRs merge. Fix every error (missing/duplicate card, cycle, drift against `main`, invalid refs) before launching any execution session. Review non-blocking file-overlap and GitHub issue warnings explicitly. If it warns that `delete_branch_on_merge` is off, merged PR branches pile up: have each session delete its own branch, and leave the repository setting to the user.
5. **Drive waves to completion (execute / `/goal` mode):**
   - Run `daedalus goal next --gh` to list tracks whose predecessors are `MERGED` and whose mapped cards are `aligned`.
   - Always land `Wave 0` (constitutional ADR / `.design-map/` updates and stale issue cleanup) before dispatching tracks that depend on updated rules.
   - For each ready track, compile the launch brief with `daedalus goal brief <track-id>` (guarantees `Door / Playbook:` first line, 3-layer SSOT pointers, and zero private-path leaks) and dispatch it via `swarm` by door: each `fg` track that ships a PR gets a Tier 2 PR session (pairing core merged units with trailing `harden` tracks per `swarm`), and each read-only `fw`, `fu`, or `fc` track runs as an async `delegate_task` worker inside the current session.
   - Record the track's `thread` immediately at launch and its `pr` as soon as the PR opens. Otherwise `next` lists the track as ready again, and this session or a rotated control tower launches it twice.
   - After each PR confirms `MERGED` on GitHub, set the track's `merged` field in the private ledger and re-run `daedalus goal check` and `daedalus goal next --gh`.
   - **Renaming a card mid-cycle:** keep the ledger's `base` unchanged. In one commit, give the new card `renamed_from: "<old-id>"` in `.design-map/map.json` and add a `kind: "changed"` entry in `decisions.json` whose `item_ids` include the new ID. Then set the ledger card's `id` to the new ID and its `was` to the old one. One decision entry can cover a batch of renames.
6. **Checkpoint drift audit:** At each phase boundary, and always before `--final`, hold merges and ledger edits. When `.design-map/qa/config.json` exists, Call the Skill tool with "feature-qa" in read-only mode to run the full offline suite at that commit. When a verdict needs a repository change, such as fixing a `FAIL` or deleting a `CLOSED` gap, land it through a PR and rerun the suite at the new commit, because the audit refuses uncommitted `.design-map/` edits. Then Call the Skill tool with "drift-audit" (default 10 passes, raise it for a large milestone, for example 20). Act on the returned Drift Packet by section:
   - **Fix now (`unmet-or-defect`):** fix immediately in this session or a ready track.
   - **Adopt (`better-departure`):** adopt without asking, sync the map, ADR, and ledger, and report a short summary afterwards.
   - **Ask the user once (`intent-drift`):** collect everything into one confirmation while unrelated fixes continue.
   - **Not drift or unverified:** leave tracked and decision-backed items alone, and report unverified ones as open.
7. **Final scoring & next re-dialogue:** When all tracks finish and `.design-map/qa/config.json` exists, Call the Skill tool with "feature-qa" for the capped release run of `live` and `manual` core journeys, within a budget the user approved. Land any resulting change through a PR and rerun at the new commit before scoring. Then run `daedalus goal check --final --gh` to prove every `do` card is `verified` with a real `main` commit, every `move` card moved, and every exit gate has verified proof. Present the midpoint report and open the next re-dialogue when requested.

## Rules

- Strictly refuse to activate on repositories without `.design-map/map.json`; never invent a parallel Markdown ledger.
- Never store the goal ledger file inside a git repository; keep private thread links, PR tracking, and host notes strictly in the external private ledger (`~/.local/share/t3-workflow/goals/`).
- Never copy card status, `done_when` text, wave numbers, or completion percentages into prose; always compute live state via `daedalus goal check` and `daedalus goal next`.
- Under read-only doors (`fu`, `fw`, `fc`), stop after Step 4 (validated ledger and readiness plan) without launching PRs or editing repository files. The one allowed change is `git pull --ff-only` on a clean checkout, which only brings in commits already on the remote. If the checkout is not clean, skip the pull and report that the result may be stale.
- Never edit `done_when` or a gate to make a drift finding disappear, and never report an audit as converged unless `daedalus goal audit packet` says so.
- Never bypass `daedalus goal brief` private-leak failures or mark a track merged before GitHub confirms `MERGED`.

## Verification

Before reporting a checkpoint or completion, confirm:

1. `daedalus check` and `daedalus goal check` (plus `--final` at cycle end) exited `0` with observed output.
2. Every launched track used a `daedalus goal brief` output with a valid `Door / Playbook:` header and zero private-leak errors.
3. The latest phase boundary has a Drift Packet whose sections were each acted on, or the gap is stated.
4. In a QA-enabled repository, the full offline run (plus the release run at cycle end) is reported with its verdict counts, or the gap is stated.
5. No private ledger or audit file, thread link, or local path was written inside the target git repository.
