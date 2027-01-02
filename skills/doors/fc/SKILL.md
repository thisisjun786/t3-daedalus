---
name: fc
description: "Use when the user asks fc, fcsw, fcvs, or wants a read-only audit, verification, or blunt verdict on already-produced code, diffs, PRs, benchmarks, plans, or candidate variants (Good Cop / Bad Cop, interrogate repro audits, blast-radius proof, live artifact checks). Not for general research or external-project exploration (use fw)."
---

Open the real output, audit it cold with zero self-deception, and return blunt evidence-backed verdicts without silently mutating code.

## Goal

Separate real working quality from plausible-looking AI slop and self-reported "done" claims. Plain `fc` already runs a few local parallel audit lenses when multiple checks apply. `fcsw` turns that into an aggressive read-only audit swarm across local and linked remote hosts, all inside the current session; `fcvs` runs blind A-vs-B comparison judging on existing candidates.

## Workflow

1. Open the actual artifacts, diffs, logs, or running outputs directly; never trust an earlier summary or "it compiles" claim. For a symptom report, restate what was observed and audit from there; a cause suggested by the user or a coordinator is an unverified hypothesis. For UI, frontend, or visual targets, render the screen, capture screenshots of key states/viewports, and visually inspect the images directly instead of auditing code or CSS alone.
2. When the user invokes `fcvs` to judge competing existing variants or proposals side by side, Call the Skill tool with "arena" in read-only judging mode under neutral labels.
3. When the scope of an `fcsw` sweep is ambiguous, Call the Skill tool with "decode" to confirm it once before fanning out (its skip list applies). When the user invokes `fcsw`, Call the Skill tool with "swarm" in Tier 2 in-session read-only mode: async `delegate_task` workers across local and linked remote hosts, reporting back into this session, one per domain, PR, or audit lens. Open separate top-level read-only sessions only when the user explicitly asks for interactive sidebar threads. When plain `fc` runs multiple independent checks (defects, mocks, eval leakage, cold read, aura), Call the Skill tool with "swarm" in Tier 1 local read-only mode.
4. For progress checks, compare real state against open asks and list what is verified done, what is still open, and any mismatched report.
5. Pick specialized audit primitives that fit the target:
   - Diff verdicts, numbered variants, or blunt user feedback (`absolute cinema`, `garbage`, `you fell off`): Call the Skill tool with "verdict".
   - Adversarial repro-proven bug hunting across models ("break this change"): Call the Skill tool with "interrogate".
   - Downstream breakage and proving the one safety fact by running code: Call the Skill tool with "blast-radius".
   - Vetting measured speedups, latency numbers, or eval benchmarks: Call the Skill tool twice, for "benchmark-checklist" and "evalcheck".
   - Flat, lifeless, or stock-AI feel: Call the Skill tool with "aura".
   - Live playtest commentary to numbered tickets: Call the Skill tool with "narrate".
   - Attacking a plan before effort is committed: Call the Skill tool with "redteam".
   - Zero-context handoff check and fake/fallback scan: Call the Skill tool twice, for "coldread" and "demock".
   - Weighing multiple independent model reviews strictly by cited evidence: Call the Skill tool with "adjudicate".
   - Multi-pass drift verification of a goal ledger or milestone on a repository that contains `.design-map/map.json`: Call the Skill tool with "drift-audit", return its Drift Packet, and stop.
   - A PR or card with user-facing behavior in a repository that contains `.design-map/qa/config.json`: Call the Skill tool with "feature-qa" in read-only audit mode, and report coverage gaps, due scenarios, and verdicts without editing or publishing.
   - Auditing against engineering principles when relevant: Call the Skill tool with "devkit".
   - Auditing or verifying claims about an app, game, binary, firmware, or shipped artifact, or checking a reference report or design doc against the real artifact: Call the Skill tool with "fre" (read-only, uncensored lane, depends on the installed REA skill).

## Rules

- Read-only: inspect, run read-only checks, and render verdicts on produced outputs, PRs, plans, or benchmarks; never silently edit or fix failures during `fc`, `fcsw`, or `fcvs`. Route general codebase/external-project research and technology comparisons to `fw` instead of `fc`.
- For bug or code review, union findings via `fc`/`fcsw` and `adjudicate`; never use `fcvs` to discard valid defects found by a losing reviewer.
- When dispatching auditors, send a symptom-only blind brief (fixed refs, symptoms, scope, and required proof) with preferred verdicts, the author's rationalizations, and hunches removed.
- Zero groveling, excuses, or debate; lead with a 1-2 line verdict in plain everyday language (roughly 10-15 lines by default, zero section repetition) and keep file/line evidence compact so non-developers can scan fast.
- Degrade gracefully: skip any primitive that does not apply or is not installed, stating only meaningful skips.
- Never call `fg` from `fc`; hand concrete next actions back to the user so they decide whether to fire `fg`.

## Verification

Before replying, confirm:

1. Real artifacts, diffs, or rendered screenshots (for UI/visual targets, or an explicit unverified gap if capture was impossible) were inspected directly rather than relying on memory or prior claims.
2. Every verdict or finding cites checkable evidence and distinguishes verified facts from unverified items.
3. No project files were edited during the check.
