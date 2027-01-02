# Zone Audit Protocol

## 1. Choose the verification lane

| Lane | Hunters and Refuters | When |
| :--- | :--- | :--- |
| Standard (default) | `claudeAgent/claude-opus-5-6` and `codex/gpt-6.3-astra` at `"high"`, one hunting and the other refuting | Most audits |
| Fable Ultracode (optional) | `claudeAgent/claude-fable-5-2` with `ultracode: true` and `effort: "high"` orchestrates the zone Hunters, and `codex/gpt-6.3-astra` at `"high"` refutes | The user asks for Fable, or a high-stakes audit such as a release gate has Fable headroom |

1. Call `orchestrator_capabilities` once in this thread, then run `t3 usage limits`, which costs no tokens. When a linked host may run the audit, add only the read-only representative-host check the user's rules already allow.
2. The Fable lane needs more than 5% remaining in the Fable weekly window (`seven_day_fable`) and in every shared account window that also limits Fable, such as the overall weekly or session window. Ignore windows scoped to other models. Quota you cannot read does not count as headroom.
3. If the user asked for Fable and it does not qualify, stop, report the remaining quota and reset time, and offer the standard lane. Never switch on your own. When you were only considering Fable yourself, use the standard lane and say so.
4. Pass the lane as an explicit `target` on every worker. In the Fable brief, authorize internal fan-out inside the assigned zones and repeat the read-only limits.
5. After the commit and zones are fixed (sections 2 and 3) and right before the first worker is dispatched, disclose one line: `engine/model · effort setting · remaining quota · pinned commit/scope · zone count · host`. Then continue without waiting, since the user's invocation authorizes the run.
6. If quota runs out or a provider falls back mid-run, stop dispatching, keep the finished results, and list unfinished zones as unverified.

If Opus or Astra is unavailable, pair the remaining one with a strong model from another provider. If only one provider is left, its findings are provisional: report them as not cross-verified, list their zones as unverified boundaries, and do not declare the round clean or the audit done.

## 2. Pin and isolate

1. Resolve the target to a full commit SHA. Uncommitted changes are out of scope and listed as an unverified boundary, unless the user asks for them. In that case, commit that exact diff inside the scratch copy as a throwaway commit before the audit starts (pass a placeholder identity with `git -c user.name=audit -c user.email=audit@example.invalid`, since the isolated environment has none), and label every result `<sha> + uncommitted diff`, never the SHA alone.
2. Set up the isolated environment first and use it for everything that follows, including the clone, the build, every repro, and every command a worker runs: a scratch `HOME`, no user or system Git config (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`), and a scrubbed environment built from an allowlist (for example `env -i` plus the few variables the build needs), never the inherited one. A toolchain or package cache installed under the real home may be exposed only by its exact path, and nothing may be written to it.
   - **Use enforced isolation, because a scratch `HOME` is not a security boundary.** Run every build, product launch, and repro in a disposable container, VM, or OS sandbox that mounts only the scratch copy and the allowed toolchain paths (read-only), holds no credentials, and has network access off. Fetch dependencies in a separate step first, with install scripts disabled, then run the install scripts the shipped build needs inside the sandbox with network off. If one cannot finish there, name the difference from the shipped artifact as an unverified boundary.
   - **Running directly on the host is an exception** for code the user owns or has confirmed as trusted, when no sandbox is available or the artifact cannot run in one, such as a native desktop app. Keep the scratch `HOME` and scrubbed environment there. Say so in the disclosure line.
   - **Never run code from an outside contributor or an unfamiliar source on the host.** If enforced isolation is unavailable, audit it by reading only, keep P0 and P1 candidates under unverified boundaries, and report why.
   - **Put the isolation in every Hunter and Refuter brief:** the exact command that enters the sandbox, the scratch path, and the rule that no target code runs outside it. When the host exception or reading-only mode applies, state that instead.
3. Create a standalone copy at `/tmp/<project>-fcu-<sha>/`, for example with `git clone --no-hardlinks` and a detached checkout of the SHA. Do not use `git worktree`, which writes to the user's repository.
4. Treat tracked source in the copy as read-only. Build outputs, ephemeral stores, and repro scripts go in untracked paths under the same directory. Give each worker that builds or writes state its own copy or build directory.
5. Run the product with an ephemeral database or store and mocked or disabled paid APIs. Never read the user's home data or keychain.
6. Build the real artifact the way the project ships it, and record the build command and version output.

## 3. Partition into zones

- Split by function (storage, scheduler, protocol, CLI, UI, packaging), not by file count. Zones do not overlap, and each seam between zones has one owner.
- Right-size the count: a small tool may need 2 or 3 zones, a large multi-service codebase more. Split a zone that one worker cannot read in full, and merge zones too thin to hide a defect.
- List anything left out as an unverified boundary before the hunt starts.

## 4. Hunter and Refuter pairs

- **Hunter:** reads the whole zone, hunts real bugs, and builds an isolated repro against the built artifact and ephemeral store. Each candidate has an ID, file and line, trigger, expected result, actual output, and proposed severity. The Hunter also lists the invariants it attacked and could not break, with the check used.
- **Refuter:** starts from the candidate and its repro command, not the Hunter's argument. It reruns the repro, looks for the guard, caller contract, or documented intent that makes the behavior correct, and returns `confirmed`, `downgraded`, or `rejected` with evidence. It also spot-checks the invariants the Hunter calls solid.
- Log every rejection with a one-line reason and report the total as `Rejected (N)`.

## 5. Severity and the real-repro gate

| Level | Meaning | Required proof |
| :--- | :--- | :--- |
| P0 | Release blocker: data loss, security breach, crash, or a broken core path | Reproduced on the real built artifact, runtime, or ephemeral store |
| P1 | Fix before release: wrong results or broken behavior with real impact | Same as P0 |
| P2 | Minor defect, token waste, doc drift, or dead code | Cited source, or a repro when cheap |

- Unit-level or mocked repros support a finding but do not open the P0 or P1 gate on their own.
- A serious suspicion that cannot be reproduced here, for example one that needs another OS, goes under unverified boundaries with the check that would settle it. Otherwise downgrade or dismiss it.

## 6. Handoff packet

Lead with the verdict, the pinned SHA, and the P0, P1, P2, and `Rejected (N)` counts. Then give:

1. **P0 release blockers:** repro, root cause, and the smallest root-cause fix pointer.
2. **P1 defects as fix clusters:** `PR A`, `PR B`, and so on, ready for parallel `fgsw` dispatch. Each cluster lists its finding IDs, the files it owns (including tests and shared files such as lockfiles), and its done check. Assign P0 fixes to clusters too. No file appears in two clusters: findings that need the same file share a cluster, and a cluster that depends on another is marked sequential.
3. **P2 summary:** minor defects, token waste, doc drift, and dead code, kept short.
4. **Verified solid areas:** invariants that survived attack, each with its check, so fix PRs do not regress them.
5. **Unverified boundaries:** what was not checked and why.

Save the packet and compact repro scripts in `/tmp/<project>-fcu-<sha>-report/`, where `<sha>` is the commit this round audited. Give the exact path in the reply, because the next round reads it from there. Then delete the scratch copies, build outputs, and ephemeral stores this run created, by exact path, and confirm they are gone.

## 7. Round 2+ targeted re-audit

Run this only when the user invokes the door again after fixes land.

1. Open the last packet by the path its round reported, which carries the previously audited SHA, not the new one. Then pin the new SHA, rebuild, and diff the two.
2. Scope the round to three things: zones the fixes touched, adjacent seams where they could regress, and newly added code. Do not rerun unaffected clean zones. Carry their earlier result forward with the SHA it was proven at.
3. Close a finding only when its original repro, rerun on the new build, shows the correct behavior and a Refuter could not reopen it with a variant. Keep finding IDs stable and mark each `closed`, `still open`, or `regressed`.
4. Recheck the verified solid areas that the diff could reach.
5. If the earlier packet or its repros are missing, this is still a Round 2+. Rebuild them from the PRs or issues that recorded them. If that is not possible, say so and ask before paying for a new full round.
6. Return the updated packet. Carry every open finding forward, including those in zones this round did not touch. The audit is done when `P0 == 0` and no P1 from any round is open, unless the user explicitly deferred it. Until then, report what remains and let the user decide on fixes and the next round.
