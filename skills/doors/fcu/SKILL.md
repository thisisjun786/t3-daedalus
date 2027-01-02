---
name: fcu
description: "Manual-only ultra-rigorous form of fc. Read-only full-codebase audit and fix-verify rounds: Hunter and Refuter pairs per zone at a pinned commit, release blockers reproduced on the real built artifact, and a handoff packet of file-disjoint PR fix clusters. Later rounds cover only fixed zones and their seams. Runs only on an explicit fcu request from the user."
disable-model-invocation: true
---

Audit a whole codebase zone by zone, prove the serious defects on the real build, and hand back a packet ready for parallel fixes.

## Goal

Find the real defects that block or endanger a release, kill the false positives, and say plainly what is solid, what is broken, and what nobody checked. Later rounds verify the fixes without paying to re-audit clean zones.

## Workflow

1. Read [references/zone-audit.md](./references/zone-audit.md) and decide the round. A first audit of this target is a full Round 1. A return after fixes is a targeted Round 2+, even when the earlier packet is missing.
2. Choose the verification lane from that reference: standard cross-provider pairs, or the optional Fable Ultracode lane after its quota check.
3. Pin the target commit SHA, create the isolated scratch copy, build the real artifact there, and partition the scope into zones. Show the one-line disclosure, then continue.
4. Call the Skill tool with "swarm" in Tier 2 in-session read-only mode to run one **Hunter** per zone in parallel on the chosen lane, working only inside the scratch copy. A worker on a linked remote host first builds the same isolated copy there from the pinned commit. In every Hunter and Refuter brief, include the isolation instructions from the reference and the exact path of the worker's own copy, and allow repro files and build outputs there only.
5. Give every candidate to an independent **Refuter** from a different provider that reruns the repro and tries to disprove it. When they still disagree, Call the Skill tool with "adjudicate".
6. Apply the real-repro gate: rerun each surviving P0 and P1 yourself against the real built artifact and an ephemeral store. Downgrade or dismiss whatever does not reproduce.
7. In a repository that contains `.design-map/qa/config.json`, Call the Skill tool with "feature-qa" in read-only audit mode inside the scratch copy, limited to offline scenarios, and merge its coverage gaps into the packet.
8. Return the handoff packet, clean up the scratch artifacts, and stop.

## Rules

- Read-only: zero tracked-file changes, zero live paid API calls from the audited product, and zero access to the user's home data, keychain, or credentials.
- User-invoked only: run when the user names this door, or when a coordinator brief relays that explicit request. Never start or suggest it from `fw`, `fu`, `fg`, `fc`, a PR, a checkpoint, or a release gate.
- The Fable Ultracode lane is optional and only for this door's read-only verification. Never use it to write fixes, and never silently swap it for the standard lane when the user asked for Fable.
- One invocation runs one round. Never start fixes or the next round on your own.
- P0 and P1 need a real repro. A theoretical finding never blocks a release.
- Report the rejected count honestly, including zero. Never pad the packet to justify the cost.
- If a primitive named above is not installed, do that step directly and note it.

## Verification

Before replying, confirm:

1. The disclosure line was shown before dispatch and matches the engines and settings that actually ran.
2. Every P0 and P1 carries a command and output you reran at the pinned SHA.
3. Fix clusters share no file, and the packet has all five parts plus `Rejected (N)`.
4. The user's checkout is unchanged, and only compact repro scripts and reports remain in `/tmp`.
