---
name: drift-audit
description: "Use when a Design-Map goal ledger reaches a phase checkpoint, before goal check --final, or when asked for a multi-pass drift audit. Runs fresh cross-model read-only passes through daedalus goal audit until new core drift stops, adds one zoom-out pass, and returns a Drift Packet with fix, adopt, and ask-once sections."
---

Audit one pinned commit against its goal ledger in fresh, mutually blind passes, and hand back a Drift Packet without editing anything.

## Goal

Find where shipped reality drifted from the contract, and stop on evidence instead of a feeling of enough. `daedalus goal audit` owns the schedule, the pass count, the streak, and the stop status. This skill owns launching the sessions it asks for, adjudicating what they return, and recording both honestly.

Read [references/pass-brief.md](./references/pass-brief.md) for the receipt formats and the bucket rules before recording anything.

## Workflow

1. **Open:** Hold ledger edits and merges, then run `daedalus goal audit open` in a clean checkout of the commit to audit (`--max 10` by default, for example `--max 20` for a large milestone). If it reports missing full-suite offline QA receipts, Call the Skill tool with "feature-qa" in read-only mode to run that full suite at the pinned commit with signed receipts stored outside git, then open once more. If the baseline check still fails, or fails for any other reason, report its errors and stop.
2. **Ask for the next wave:** Run `daedalus goal audit next --json`. Follow its `action`: `launch`, `adjudicate`, or `stop`.
3. **Launch the seats:** Call the Skill tool with "swarm" in Tier 1 local read-only mode, one fresh `delegate_task` session per seat with that seat's `target` and its `brief` pasted verbatim, each in an isolated worktree at the pinned commit. Launch all seats of a wave in parallel. Use the zoom-out `fallback_target` only when the first target is unavailable, and record why.
4. **Record each pass:** Wrap the leaf report with `type`, `wave`, `seat`, `task_id`, and `model`, then run `daedalus goal audit record <receipt.json>`. When a session fails or its report is rejected, record a `refill` for it and launch one fresh replacement. When the replacement fails too, record a `settle` that omits the seat.
5. **Adjudicate the wave:** When `next` lists candidates, Call the Skill tool with "adjudicate" from a session that ran no seat. Merge candidates with one root cause into one verdict, recheck each against the pinned commit, then record the `adjudication`.
6. **Repeat** steps 2 to 5 until `action` is `stop`.
7. **Hand over:** Run `daedalus goal audit packet` and return it. Under a read-only door, stop here. Under an execute door, the calling session acts on the packet: fix section 1 now, adopt section 2 with a doc sync and a short summary afterwards, and put section 3 to the user as one confirmation while unrelated fixes continue.

## Rules

- This skill is read-only. It never edits the repository, the map, or the ledger, even when a fix is obvious.
- One pass is one fresh session with its own `task_id` and one receipt. Never split a session into several passes, and never count adjudicators or refills as passes.
- Never tell a leaf about earlier passes: no titles, severities, counts, streaks, or model names beyond what the generated brief contains.
- Never nest fan-out. Leaves do not delegate and do not invoke `swarm` or `drift-audit`. For a fresh frame or an adversarial angle, rely on the lenses and the zoom-out instead of calling `multiview` or `interrogate`.
- Classify by checked evidence, never by how many passes agreed. Keep what nobody could settle as `unverified` or `contested`.
- `better-departure` needs proof of unchanged behavior and a measured gain, and never a weaker `done_when` or gate. Any doubt makes it `intent-drift`.
- Report the status word exactly. Only `converged` and `converged-with-unverified` mean the loop converged, and neither means the code is clean.
- Keep audit files and receipts outside git. Before posting a packet anywhere public, run `daedalus goal audit packet --public`.
- After fixes land, the pinned commit is stale. Audit again by opening a new loop, never by extending the old one.

## Verification

Before replying, confirm:

1. `daedalus goal audit next` reported `stop`, or the report says plainly that the loop was cut short.
2. The packet header was quoted unchanged, including passes, distinct task IDs, adjudicators, refills, and status.
3. `git status` in the audited checkout is as clean as it was at the start.
