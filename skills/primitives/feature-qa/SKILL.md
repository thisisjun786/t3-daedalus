---
name: feature-qa
description: "Use when a repo with .design-map/qa/config.json adds, changes, audits, or releases user-facing behavior, or when the user asks to create or maintain a feature map. Maps features to real entry points, co-ships product-entry scenarios with feature PRs, runs only the affected ones, interrogates the live product for defects that scripted passes hide, and triages PASS, FAIL, BLOCKED, GAP, and CLOSED without gaming the result."
---

Keep a feature map of what users can actually do, and prove each feature by driving the shipped product the way a user does.

## Goal

Catch features that pass unit tests but are unwired, silently disabled, or broken at the real entry point, and features that exit 0 while doing the wrong thing. QA has two layers:

- **Layer 1, Deterministic Regression Matrix:** declared scenarios that lock the known contract and rerun automatically. Modes: Map, Author, Run, and Triage.
- **Layer 2, Live-Use Interrogation:** real, unscripted use that inspects what happened inside and asks "doesn't that look weird? Why?" until the cause is proven. Mode: Interrogate. Every confirmed finding becomes a Layer 1 check.

The `daedalus qa` CLI owns selection, classification, and receipts for Layer 1. This skill owns the judgment around it: what to map, what counts as proof, what looks wrong, and how to triage honestly.

- Read [references/feature-map.md](./references/feature-map.md) before writing a feature file, judging a `gap`, or running the release checklist.
- Read [references/live-interrogation.md](./references/live-interrogation.md) before running Interrogate or promoting its findings.

## Workflow

1. **Confirm the door, then the switch.**
   - Under a read-only caller (`fc`, `fw`, `fu`, or an audit), never edit the repository, run `daedalus qa init`, or publish. Run only the scope the caller asked for, report coverage gaps, due scenarios, and verdicts, then stop. When an audit needs full-suite receipts, run `daedalus qa run --scope full --sign <signer>` at the pinned commit, which stores them outside git. The caller's scope also decides Interrogate: run it when the caller asks for interrogation or for an open-ended product audit. When the caller names a narrower run, such as the full offline suite or due scenarios, do not add it, and report Layer 2 as not run.
   - QA is enabled only when `.design-map/qa/config.json` exists. When it is missing, say so and stop, unless the user asked an execute door to adopt QA, in which case run `daedalus qa init`.
2. **Pick the mode.** Use Map to create or maintain the map, Author when a PR touches a user-facing card, Run for a PR, checkpoint, or release, Interrogate to hunt for what the scenarios miss, and Triage for every verdict that is not `PASS`.
3. **Map.**
   - Create: start with the 3 to 5 primary user-facing features. For each, write `.design-map/qa/features/<id>.json` with its sub-features as scenarios, every real entry point in `reach`, the interaction in `input`, the observable proof in `expect`, and traps in `gotchas`. Prove the first scenario end to end before writing the rest.
   - Maintain: sweep the whole map against the source and recent changes. Fix stale entry points, missing features, and unlinked cards. Report a product regression instead of rewriting the map to match it. End as `clean`, `changed`, or `blocked`.
4. **Author.** Co-ship the product-entry scenario in the same PR as the card change. When the entry wiring lands in a later wave, ship an owned `gap` with the exact `expected_failure` observed today. Watch every new scenario fail for the right reason before trusting its pass.
5. **Run the smallest sufficient scope**, on the final commit. Any later commit makes signed receipts stale for a PR, so rerun and sign again.
   - PR: `daedalus qa due --base <ref>`, then `daedalus qa run --base <ref>` for affected offline scenarios, core smoke, and prior failures. This costs no model calls. Lanes with `ci` proof run in CI. For each due lane with `signed` proof (a real OS or hardware), push the commit, then run `daedalus qa run --lane <lane> --base <ref> --sign <signer> --publish` on that host. CI verifies the Ed25519 receipt for the exact head commit against the signers in the base commit. Check it with `daedalus qa verify --base <sha> --head <sha>`.
   - Checkpoint: `daedalus qa run --scope full --sign <signer>` for every offline scenario. The drift audit reads these local receipts.
   - Milestone or release exit, before `daedalus goal check --final`: `daedalus qa run --scope release --sign <signer>`, which adds the capped `core` journeys in the `live` and `manual` tiers. Get the real-model budget approved first, then pass `--authorize-live`. Without it the run refuses to start.
   - When lanes live on different hosts, run each with `--lane <lane>` on its own host. With no authorized signer on a host, report those receipts as missing instead of claiming the scope passed.
6. **Interrogate** at checkpoints, after major multi-module wiring, before releases, or whenever scripted passes look suspiciously clean while real use feels slow or wrong. Under a read-only caller, step 1 decides whether it runs.
   - Give the shipped product a real task from a clean, disposable state. Get any real-model budget approved first.
   - Check all five axes: outcome validity, persisted state, resource and latency sanity, clean-start defaults, and UI and status truth.
   - Follow each oddity with "why?" probes until the root cause is proven, then log the finding with its severity.
   - Promote each confirmed finding into a permanent Layer 1 scenario or stricter assertion with its fix. Under a read-only caller, report the proposed scenario instead.
7. **Triage by verdict.**
   - `FAIL`: fix the product, or fix the scenario only when it contradicts the recorded contract.
   - `BLOCKED`: restore the missing prerequisite and rerun. It is not a pass and not a gap.
   - `GAP`: the known failure still matches. Keep its owner current and its card unverified.
   - `CLOSED`: the gap now passes. Delete the `gap` in the same PR so the scenario becomes a permanent `PASS`.
8. **Report** the commit, scope, counts per verdict, open gaps with owners, interrogation findings with severity and promoted check, and everything that did not run.

## Rules

- Drive the shipped entry point: a CLI command, HTTP route, UI action, or public package export. Internal setters, test-only endpoints, and unit mocks are never product QA.
- **No shell passes.** Never declare `PASS` only because a command exited 0 or returned an error-free reply. Each pass needs a checked outcome plus every relevant side effect: correct attribution, no noise, no duplicates, and no leftover state.
- Treat a glaring token, latency, or scan-scope anomaly on a trivial task as a `FAIL`, even when the reply is correct. The same goes for a silent fallback from a documented default, and for a status readout that contradicts the runtime.
- Never close a confirmed Layer 2 finding without a permanent Layer 1 check that fails on the old behavior. Never use Layer 2 results as receipts.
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
3. No claimed `PASS` is a shell pass: each names the outcome and the state, cost, default, or readout evidence that was inspected.
4. When Interrogate ran, each of the five axes is reported as `checked` with evidence, `not applicable` with a reason, or `blocked` with the missing access. A `blocked` axis is never reported as covered. Every confirmed finding has a promoted or proposed Layer 1 check that a `daedalus qa run` scope selects, or is listed as open.
5. Every non-`PASS` verdict, open gap, and skipped tier is listed with its reason.
6. Under a read-only caller, `git status` is unchanged.
