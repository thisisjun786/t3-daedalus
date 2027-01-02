---
name: fuu
description: "Manual-only ultra-rigorous form of fu. Read-only spec and architecture stress-test before a major redesign or risky migration: evidence-backed domain extraction, outside references and postmortems, competing options, and isolated probes that try to break the weakest premise. Closes with pass/fail criteria and explicit cuts. Runs only on an explicit fuu request from the user."
disable-model-invocation: true
---

Try to break a major spec or design with evidence and probes while changing it is still cheap, then lock it with no ambiguity left.

## Goal

Return a spec that survived a serious attempt to falsify it, with pass/fail acceptance criteria and explicit cuts, or the concrete counterexample that sinks it. All of this happens before any production code starts.

## Workflow

1. Call the Skill tool with "readback" to number every ask, limit, and invariant. Then extract the real domain rules from the current source, data, and docs at a pinned commit, citing each one.
2. Call the Skill tool with "architect" in design-only mode to scout prior art, outside references, and failure postmortems, and to lay out the proposed design beside at least one real competitor. Give each its state ownership, migration path, and rollback path.
3. Split the attack surface into the zones that apply, such as data model and migration, concurrency and ordering, failure and recovery, scale limits, security boundaries, and operations.
4. Call the Skill tool with "swarm" in Tier 2 in-session read-only mode to run one **Hunter** per zone in parallel across local and linked remote hosts, with its standard routing. Each Hunter attacks every option for hidden constraints and builds a counterexample as a throwaway simulation, model, or probe. Give each Hunter and Refuter its own scratch directory outside the repository, name its exact path in the brief, and allow writes there only.
5. Send each counterexample to an independent **Refuter** from a different provider. It reruns the probe and checks whether it breaks a numbered invariant or only an unrealistic setup. When they still disagree, Call the Skill tool with "adjudicate".
6. Call the Skill tool with "redteam" on the surviving design to name its weakest premise and the cheapest experiment that could kill it. Run that experiment when it is safe and isolated. If the premise breaks, revise the design and repeat steps 4 to 6 on the changed part.
7. Close every open point: settle technical choices with evidence, and ask the user only about genuine product, taste, budget, or irreversible forks, one question per turn.
8. Deliver the verdict (`commit`, `revise`, or `abandon`) and the locked spec: numbered requirements, pass/fail acceptance criteria, explicit non-goals and cuts, rejected options with reasons, proven counterexamples, and the proof each remaining risk needs.

## Rules

- Read-only: zero repository edits and no production code. Probes touch no live data and are removed afterward, with only compact repro scripts kept outside the repository.
- Trusted repositories (the user's own or confirmed by them) run probes and builds normally in an isolated worktree or temp directory. Untrusted or contributor-controlled code runs only inside OS isolation (container, VM, or OS sandbox) without credentials, or falls back to static read-only inspection. State which case applies in every worker brief.
- User-invoked only: run when the user names this door, or when a coordinator brief relays that explicit request. Never start or suggest it from `fw`, `fu`, `fg`, `fc`, a PR, a checkpoint, or a release gate.
- Ultra means wide parallel coverage plus a stricter process, not a bigger model. Keep the standard 2-axis routing and effort levels from `swarm`, and never raise effort or switch to a flagship tier because this door was invoked. The Fable verification lane belongs to `fcu` alone.
- Never return `commit` while an ambiguity could change what gets built. A premise that cannot be tested yet becomes a named risk with an owner and the check that settles it, never a silent assumption.
- When no second provider is available for the Refuter, say so and never return `commit`.
- A simulated result holds only for what was simulated. State the gap to the real system.
- Cut scope openly. Every dropped ask appears under non-goals with its reason.
- Never start implementation. The user decides what happens after the verdict.
- If a primitive named above is not installed, do that step directly and note it.

## Verification

Before replying, confirm:

1. Every acceptance criterion can be answered pass or fail by a named check.
2. Every numbered ask is in the spec or listed as a cut, and every invariant was attacked or listed as untested.
3. The weakest premise was probed, or the reason it could not be is stated.
4. The repository is unchanged and scratch artifacts are gone, apart from kept repro scripts.
