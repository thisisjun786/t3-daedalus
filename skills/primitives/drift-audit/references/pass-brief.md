# Pass Briefs, Receipts & Buckets

`daedalus goal audit next --json` prints a complete brief per seat. Paste it verbatim. This page explains what the brief guarantees and how to record results.

## What Every Leaf Brief Mandates

- Door `fc`, read-only, zero file edits.
- An isolated worktree at the pinned commit, confirmed with `git rev-parse HEAD` before any work.
- Zero sub-delegation. The leaf never invokes `swarm` or `drift-audit`.
- A citation for every checked item and a location for every finding. An empty findings list is a valid result.

## Seats

| Lens | Question |
|---|---|
| L1 Promise | Do code and proof satisfy every `done_when` and gate? |
| L2 Reality | Is it wired to the shipped entry point, or mocked, unwired, or falsely `verified`? |
| L3 Failure | What breaks on restart, partial failure, concurrency, restore, or boundary inputs? |
| L4 Decisions | Do defaults, ADRs, external boundaries, and contract edits since base match recorded decisions? |
| Z Zoom-out | Ignoring the checklists, what is missing in end-to-end journeys, cross-module seams, unwritten premises, and product intent? |

Seats named `O` run on `opus`, `A` on `astra`, and `Z` on `neon` with `opus` as the fallback.

Wave 1 and the zoom-out carry no exclusions. Later waves list bare coordinates of confirmed findings (`D01 | <card-or-gate-id> | <path#symbol>`) so leaves skip that exact defect. A different defect at the same location is still reportable.

## Receipts

One JSON file per call to `daedalus goal audit record`. Unknown keys are rejected.

**Pass.** The leaf returns `sha`, `coverage`, and `findings`. The coordinator adds the rest.

```json
{
  "type": "pass", "wave": 1, "seat": "O-L1", "task_id": "<session id>", "model": "claudeAgent/claude-opus-5-6",
  "sha": "<pinned commit>",
  "coverage": [{ "ref": "core/resume", "cite": "src/resume.mjs#resume", "checked": "Order is read back from disk" }],
  "findings": [{
    "ref": "core/resume", "location": "src/resume.mjs#load", "title": "Resume drops the last step",
    "expected": "Every step survives", "observed": "The last step is missing", "recheck": "npm test -- resume"
  }]
}
```

- `cite` is `path#symbol`, `path:line`, `cmd:<command>`, or `commit:<sha>`. Locations are repository paths without spaces.
- `ref` is a card, gate, or contract edit ID. Findings and zoom-out coverage may also use `journey:<kebab-name>`.
- Together, the passes of a wave must cover every card and gate, and the L4 seat must cover every contract edit. Otherwise the wave cannot extend the streak, and the L4 lens counts as run only when one L4 pass covered them all.
- `model` is the seat's `target`, as `model` or `providerInstanceId/model`.
- A zoom-out that ran on `opus` also needs `fallback_reason`.

**Refill.** A session that failed, before its replacement runs: `{ "type": "refill", "wave", "seat", "task_id", "sha", "reason" }`.

**Settle.** Give up on seats: `{ "type": "settle", "wave", "omitted": [{ "seat", "reason" }] }`. An omitted seat resets the streak and still spends its slot.

**Adjudication.** Candidate IDs come from `next`. Every candidate needs exactly one verdict.

```json
{
  "type": "adjudication", "task_id": "<adjudicator session id>", "sha": "<pinned commit>",
  "verdicts": [
    {
      "candidates": ["1:O-L1:1", "1:A-L3:2"], "status": "confirmed", "bucket": "unmet-or-defect", "core": true,
      "root_cause": "load stops one entry early", "requirement": "core/resume.done_when[0]",
      "recheck": "Ran npm test -- resume at the pinned commit, last step missing"
    },
    { "candidates": ["1:A-L2:1"], "status": "rejected", "reason": "decision-backed", "cite": "decision:d3" },
    { "candidates": ["1:O-L4:1"], "status": "unverified", "reason": "Needs a live account" }
  ]
}
```

- Identical `root_cause`, `ref`, and `location` merge on their own. Merge the same defect seen in different places yourself, by listing its candidates together.
- Other fields default to the first candidate's. `recheck` or `citation` must be the adjudicator's own.
- `status` is `confirmed`, `duplicate` (with `duplicate_of`), `rejected`, `unverified`, or `contested`.
- Reject reasons: `tracked`, `decision-backed`, `external`, `not-reproduced`, each with `cite`.
- To change an earlier verdict, use `"update": "D01"` or the candidate ID instead of `candidates`. A newly confirmed core drift resets the streak, and reopens a stopped loop while budget remains.

`core` is `true` when the drift breaks a contract entry, a gate, a recorded decision, or a user journey. Otherwise it is `false` with a `minor_reason`.

## The Three Buckets

| Bucket | Use for | Also required |
|---|---|---|
| `unmet-or-defect` | A recorded requirement is not met, or behavior is broken | `requirement`, `expected`, `observed`, `location` |
| `better-departure` | The code left the plan, and only cost, complexity, or performance changed, for the better | The three guards below, `core: false` |
| `intent-drift` | Any change to product direction, UX, user-facing behavior, external contract, or policy, even an improvement, and any real doubt | `question` for the user |

`requirement` is a contract entry such as `core/resume.done_when[0]`, a gate ID, `decision:<id>`, `adr:<number>`, or a contract edit ID.

`better-departure` guards, all enforced by the CLI:

- `weakens_contract: false`. A card whose contract lost or reworded text since base is refused outright.
- `behavior_invariant_proof` with evidence for `behavior`, `defaults`, `external_contract`, `scope`, and `policy`.
- `improvement_proof` with `metric`, `before`, `after`, and `regression_check`. `before` and `after` are differing measurements.

## Stop Status

| Status | Meaning |
|---|---|
| `converged` | At least two clean passes in a row, both model families in that streak, all four lenses run, and the zoom-out done |
| `converged-with-unverified` | The same, with `unverified` or `contested` items left |
| `candidate-unconfirmed` | The streak held, but no budget was left for the zoom-out |
| `exhausted` | The budget ran out first |
