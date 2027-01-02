---
name: fwu
description: "Manual-only ultra-rigorous form of fw. Read-only deep research and forensics across a full codebase or several connected systems: zone-partitioned source anatomy, Hunter and Refuter cross-checks, runtime probes, and a decision-ready verdict that separates verified, refuted, and unverified. Runs only on an explicit fwu request from the user."
disable-model-invocation: true
---

Extract the truth about a codebase or system from primary sources, attack every claim, and close with a verdict the user can act on.

## Goal

Answer a question too wide or too deep for an ordinary `fw` pass. Every fact comes from a source opened in this run, no summary is trusted, and the result ends in a clear decision instead of a pile of notes.

## Workflow

1. Lock the question, the decision it feeds, and what counts as answered. Restate observed symptoms, log any suggested cause as one unverified hypothesis, and pin the commit, version, or capture time of every source.
2. Split the whole scope into non-overlapping zones by subsystem, data flow, or system boundary, sized to the question. Name an owner for each seam between zones.
3. Call the Skill tool with "swarm" in Tier 2 in-session read-only mode to run one **Hunter** per zone in parallel across local and linked remote hosts, with its standard routing. Each brief is blind and symptom-only. It asks for the zone's anatomy from source, and for claims that each carry an exact location, a repeatable check, and what would disprove them.
4. Give each Hunter's claims, without its reasoning or confidence, to an independent **Refuter** from a different provider. The Refuter opens the primary sources itself and tries to disprove each claim.
5. Where reading cannot settle a claim, run a read-only runtime probe against a scratch copy or ephemeral store outside the repository. Give each Hunter or Refuter that runs one its own scratch directory, name its exact path in the brief, and allow writes there only.
6. For outside facts, versions, or documented behavior, Call the Skill tool with "factcheck". When Hunter and Refuter still disagree, Call the Skill tool with "adjudicate".
7. Trace the seams between zones yourself, then send each remaining gap that could change the verdict through steps 3 to 5 once more.
8. Close with the verdict first, then the anatomy with sources, refuted hypotheses with what killed them, and unverified boundaries, each with the check that would settle it.

## Rules

- Read-only: zero repository edits and zero mutating commands on live systems. Remove probe artifacts afterward.
- Trusted repositories (the user's own or confirmed by them) run probes and builds normally in an isolated worktree or temp directory. Untrusted or contributor-controlled code runs only inside OS isolation (container, VM, or OS sandbox) without credentials, or falls back to static read-only inspection. State which case applies in every worker brief.
- User-invoked only: run when the user names this door, or when a coordinator brief relays that explicit request. Never start or suggest it from `fw`, `fu`, `fg`, `fc`, a PR, a checkpoint, or a release gate.
- Ultra means wide parallel coverage plus a stricter process, not a bigger model. Keep the standard 2-axis routing and effort levels from `swarm`, and never raise effort or switch to a flagship tier because this door was invoked. The Fable verification lane belongs to `fcu` alone.
- Zero guessing and zero summary-trusting: docs, comments, commit messages, and worker reports are leads until the source confirms them.
- A claim stays unverified until a Refuter from another provider checked it. When no second provider is available, say so and report the affected claims as unverified.
- Stop when the question is answered and no open gap could change the verdict. Do not keep digging for completeness.
- Hand fixes back to the user as next actions. Never start implementation.
- If a primitive named above is not installed, do that step directly and note it.

## Verification

Before replying, confirm:

1. The reply opens with one decision-ready verdict that answers the locked question, or states exactly what blocks it.
2. Every verified fact cites a primary source or probe output and survived a Refuter.
3. Every zone and seam is covered or listed as an unverified boundary.
4. The repository is unchanged and scratch artifacts are gone.
