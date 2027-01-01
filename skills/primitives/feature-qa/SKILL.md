---
name: feature-qa
description: "Use when a repo with .design-map/qa/config.json adds, changes, audits, or releases user-facing behavior, or when the user asks to create or maintain a feature map. Maps features to real entry points, co-ships product-entry scenarios with feature PRs, runs only the affected ones, and triages PASS, FAIL, BLOCKED, GAP, and CLOSED without gaming the result."
---

Keep a feature map of what users can actually do, and prove each feature by driving the shipped product the way a user does.

## Goal

Catch features that pass unit tests but are unwired, silently disabled, or broken at the real entry point. The `daedalus qa` CLI owns selection, classification, and receipts. This skill owns the judgment around it: what to map, what counts as proof, and how to triage honestly.

Read [references/feature-map.md](./references/feature-map.md) before writing a feature file, judging a `gap`, or running the release checklist.

## Workflow

1. **Confirm the door, then the switch.**
   - Under a read-only caller (`fc`, `fw`, `fu`, or an audit), never edit the repository, run `daedalus qa init`, or publish. Run only the scope the caller asked for, report coverage gaps, due scenarios, and verdicts, then stop. When an audit needs full-suite receipts, run `daedalus qa run --scope full --sign <signer>` at the pinned commit, which stores them outside git.
   - QA is enabled only when `.design-map/qa/config.json` exists. When it is missing, say so and stop, unless the user asked an execute door to adopt QA, in which case run `daedalus qa init`.
2. **Pick the mode.** Use Map to create or maintain the map, Author when a PR touches a user-facing card, Run for a PR, checkpoint, or release, and Triage for every verdict that is not `PASS`.
3. **Map.**
   - Create: start with the 3 to 5 primary user-facing features. For each, write `.design-map/qa/features/<id>.json` with its sub-features as scenarios, every real entry point in `reach`, the interaction in `input`, the observable proof in `expect`, and traps in `gotchas`. Prove the first scenario end to end before writing the rest.
   - Maintain: sweep the whole map against the source and recent changes. Fix stale entry points, missing features, and unlinked cards. Report a product regression instead of rewriting the map to match it. End as `clean`, `changed`, or `blocked`.
4. **Author.** Co-ship the product-entry scenario in the same PR as the card change. When the entry wiring lands in a later wave, ship an owned `gap` with the exact `expected_failure` observed today. Watch every new scenario fail for the right reason before trusting its pass.
5. **Run the smallest sufficient scope**, on the final commit. Any later commit makes signed receipts stale for a PR, so rerun and sign again.
   - PR: `daedalus qa due --base <ref>`, then `daedalus qa run --base <ref>` for affected offline scenarios, core smoke, and prior failures. This costs no model calls. Lanes with `ci` proof run in CI. For each due lane with `signed` proof (a real OS or hardware), push the commit, then run `daedalus qa run --lane <lane> --base <ref> --sign <signer> --publish` on that host. CI verifies the Ed25519 receipt for the exact head commit against the signers in the base commit. Check it with `daedalus qa verify --base <sha> --head <sha>`.
   - Checkpoint: `daedalus qa run --scope full --sign <signer>` for every offline scenario. The drift audit reads these local receipts.
   - Milestone or release exit, before `daedalus goal check --final`: `daedalus qa run --scope release --sign <signer>`, which adds the capped `core` journeys in the `live` and `manual` tiers. Get the real-model budget approved first, then pass `--authorize-live`. Without it the run refuses to start.
   - When lanes live on different hosts, run each with `--lane <lane>` on its own host. With no authorized signer on a host, report those receipts as missing instead of claiming the scope passed.
6. **Triage by verdict.**
   - `FAIL`: fix the product, or fix the scenario only when it contradicts the recorded contract.
   - `BLOCKED`: restore the missing prerequisite and rerun. It is not a pass and not a gap.
   - `GAP`: the known failure still matches. Keep its owner current and its card unverified.
   - `CLOSED`: the gap now passes. Delete the `gap` in the same PR so the scenario becomes a permanent `PASS`.
7. **Report** the commit, scope, counts per verdict, open gaps with owners, and everything that did not run.

## Rules

- Drive the shipped entry point: a CLI command, HTTP route, UI action, or public package export. Internal setters, test-only endpoints, and unit mocks are never product QA.
- Declare `requires_engines` for every engine the behavior depends on, so a disabled or bypassed engine fails the scenario instead of passing on a fallback.
- Never widen an `expected_failure`, and never relabel `FAIL` or `BLOCKED` as `GAP`, to get green.
- Never mark a user-facing card `qa_exempt: "library-only"` to avoid QA. `process-only` is valid only on `pillar` cards.
- Never delete or downgrade a scenario quietly. A real contract change needs a new `changed` decision in the same PR.
- `live` and `manual` results never replace the offline scenario a `verified` card needs, and never run on routine PRs.
- Sign only from a clean tree, with a key already authorized for that lane. Never publish a receipt under a read-only caller, and never run unreviewed fork code on a signing host.
- Keep keys, receipts, and raw evidence outside git.
- When an older installed CLI lacks a `daedalus qa` subcommand, do any map and authoring work the caller allows, drive the entry point directly, and report the CLI verdict as unverified. Never invent a receipt.

## Verification

Before replying, confirm:

1. `daedalus check` exited `0` after any map edit, or its errors are reported. This proves the feature files only when the installed CLI lists `daedalus qa` in `--help`. On an older CLI, compare them by hand with the reference and report the schema as unverified.
2. Every claimed `PASS` came from a real entry point at the named commit, and every new scenario was seen failing first.
3. Every non-`PASS` verdict, open gap, and skipped tier is listed with its reason.
4. Under a read-only caller, `git status` is unchanged.
