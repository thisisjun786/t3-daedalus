---
name: fgu
description: "Manual-only ultra-rigorous form of fg. Full-cycle delivery for hard or high-stakes work: bones-first implementation with root-cause fixes, product-entry QA and live-use interrogation, blind cross-provider refutation, scoped hardening, and verified closure with pass/fail proof. Uses standard model routing. Runs only on an explicit fgu request from the user."
disable-model-invocation: true
---

Take hard work from a clean first slice to a proven finish, with no step skipped and no loose end left.

## Goal

Deliver a root-cause solution that works through the real product entry point, survives blind refutation, and closes with explicit pass/fail proof for every agreed criterion.

## Workflow

1. Lock the goal, stopping point, invariants, and a numbered list of pass/fail done checks. When earlier attempts fell short, collect the evidence for why without inheriting their theories.
2. Create an isolated worktree from a pinned base. Reproduce the failure or record the baseline before changing anything.
3. Call the Skill tool with "devkit" to open only the matching playbook and principles. When the work crosses module boundaries, Call the Skill tool with "architect" to choose the design.
4. Build bones first: one thin slice that works end to end, then widen it. For a new feature or UI, Call the Skill tool with "cook". When the work splits into truly independent slices, Call the Skill tool with "swarm" in Tier 2 in-session execute mode to fan them out across local and linked remote hosts, with its standard routing.
5. Fix every defect at its root. If the same root cause survives two fixes, go back to step 3 and change the design.
6. Prove it through the real product entry point:
   - In a repository that contains `.design-map/qa/config.json`, Call the Skill tool with "feature-qa" to co-ship the product-entry scenarios, run the affected ones, and run its Layer 2 live-use interrogation on the changed behavior.
   - Elsewhere, drive the built product through its real entry point with a real task, and inspect the outcome, stored state, cost, defaults, and status readouts directly.
7. When the goal itself is to speed up or harden an existing core path, Call the Skill tool twice, for "harden" and "benchmark-checklist". For any other measured claim, Call the Skill tool with "benchmark-checklist". When feature work exposes wider hardening needs, list them as a follow-up instead of growing this change.
8. Commit the candidate, then Call the Skill tool with "interrogate" for blind refutation, with at least one adversary from a different provider than the builder. Run it from the worktree that holds the candidate, name the candidate and base SHAs in every brief, and discard any round whose adversary did not test that candidate. Share scope and intent, never the builder's reasoning. Fix verified findings and refute the new head again until a round returns none.
9. On the final commit, rerun every done check, the tests, and the affected product-entry checks.
10. Close at the agreed stopping point through the matched `devkit` PR playbook and the repository's own gates. Report each done check as `PASS` or `FAIL` with its proof, then anything unverified.

## Rules

- Zero hedging and zero band-aids: never hide a defect behind a cache, retry, clamp, timeout, or swallowed error. A cache or retry is allowed only as a designed part of the solution with its own proof.
- Trusted repositories (the user's own or confirmed by them) run probes and builds normally in an isolated worktree or temp directory. Untrusted or contributor-controlled code runs only inside OS isolation (container, VM, or OS sandbox) without credentials, or falls back to static read-only inspection. State which case applies in every worker brief.
- User-invoked only: run when the user names this door, or when a coordinator brief relays that explicit request. Never start or suggest it from `fw`, `fu`, `fg`, `fc`, a PR, a checkpoint, or a release gate.
- Ultra means wide parallel coverage plus a stricter process, not a bigger model. Keep the standard 2-axis routing and effort levels from `swarm`, and never raise effort or switch to a flagship tier because this door was invoked. The Fable verification lane belongs to `fcu` alone.
- Never ship without a completed blind round from a second provider. If none is available, stop before shipping and report the candidate as unrefuted.
- Stay inside the agreed scope. Deploys, deletions, paid external calls including live-model QA budgets, and other irreversible actions still need the user's approval.
- Zero loose ends: every finding, open criterion, and leftover is fixed, listed as a named follow-up, or reported as a blocker.
- If a primitive named above is not installed, do that step directly and note it.

## Verification

Before reporting done, confirm:

1. The original failure or baseline was captured first, and every done check has a `PASS` or `FAIL` with real output from the final commit.
2. The product-entry run inspected outcomes and side effects, not only exit codes.
3. The last refutation round ran on the final code and returned no verified finding.
4. No band-aid, dead scaffolding, or unrelated change remains in the diff.
