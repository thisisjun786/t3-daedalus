# Feature Map, Entry Proof, Gaps & Release Checklist

The feature map is the maintained list of what users can do and how to prove it. It lives in `.design-map/qa/features/`, one file per feature, so parallel PRs rarely collide. On a CLI that lists `daedalus qa` in `--help`, `daedalus check` validates it. An older CLI ignores these files, so its pass says nothing about them. `daedalus qa matrix` prints a readable table. Never commit the generated matrix.

## Write a Feature File

Gather the facts from the repository first: routes, commands, menus, package exports, and user docs. Ask the user only what the source cannot show.

`.design-map/qa/features/export-report.json`:

```json
{
  "name": "Export a report",
  "reach": ["app export --format pdf", "File > Export"],
  "gotchas": ["The export runs in the background. Wait for the finished status, not a fixed sleep."],
  "scenarios": [
    {
      "id": "export-report.pdf",
      "title": "CLI export writes a readable PDF",
      "cards": ["core/export"],
      "entry": "cli",
      "tier": "offline",
      "lane": "ci",
      "core": true,
      "requires_engines": ["pdf-renderer"],
      "input": { "args": ["export", "--format", "pdf"] },
      "expect": "Exit 0, and the written file opens as a PDF with the report title on page 1"
    },
    {
      "id": "export-report.menu",
      "title": "File menu export writes the same PDF",
      "cards": ["core/export"],
      "entry": "ui",
      "tier": "offline",
      "lane": "desktop",
      "core": false,
      "requires_engines": ["pdf-renderer"],
      "input": { "menu": ["File", "Export"] },
      "expect": "The finished status appears, and the saved file matches the CLI export",
      "gap": {
        "owner": "#123",
        "expected_failure": { "error": "menu item not found: Export" }
      }
    }
  ]
}
```

| Field | Write this |
|---|---|
| `reach` | Every way a user gets there, in the user's words. Proof through one entry point does not cover the others. |
| `scenarios[]` | One sub-feature each: the happy path first, then empty, error, cancel, and persistence states that matter |
| `cards` | The Design Map cards this scenario proves |
| `entry` | `cli`, `http`, `ui`, or `package` |
| `tier` | `offline` (deterministic, no model cost), `live` (real model or service), or `manual` (a person judges, including visual checks) |
| `lane` | A lane declared in `config.json`. Its `proof` is `ci` or `signed`. |
| `core` | `true` only for journeys whose failure makes the product unusable |
| `requires_engines` | Engines that must really run. The runner reports `fail` or `blocked` when one is off or replaced by a fallback. |
| `input` | The literal action, with stable handles such as flags, routes, roles, and accessible names |
| `expect` | The exact end state a user can observe, plus its side effect. Never only "exits 0" or "replies". See [Write a Strict `expect`](#write-a-strict-expect). |
| `gotchas` | Traps that waste or invalidate a run, including missing prerequisites |

Grow the map in this order:

1. List the 3 to 5 primary features and their entry points.
2. Write one scenario, run it end to end, and check its evidence.
3. Fill in the remaining primary features.
4. Extend with each feature PR after that.

## Write a Strict `expect`

"Exited 0" and "non-empty reply" are shell passes: a broken feature can satisfy both. State the correct outcome, then add each of these that the feature can get wrong:

| Assert | Example |
|---|---|
| Outcome | The reply names the 2 matching files, and no others |
| Persisted-state hygiene | Exactly one record is stored, under the role `user`, with no boilerplate saved beside it |
| Baseline cost | A one-word input uses at most 2,000 prompt tokens, and the search opens only indexed files |
| Clean-start defaults | A fresh home uses the documented database, not a fallback file |
| Readout accuracy | The status panel shows the model that served the request |

Take each bound from a measured healthy baseline plus headroom. Prefer counters to wall-clock time, which varies by host. The runner must check every clause, because the CLI never evaluates `expect` itself.

## Write a Lane Runner

A lane's `runner` is an argument array that `daedalus qa run` starts without a shell, or `"prompt"` to ask a person on a terminal. A command runner reads one JSON request on stdin and prints one JSON object per line on stdout, one per scenario:

```text
stdin   {"protocol":1,"sha":"...","lane":"ci","scenarios":[{"id","title","cards","entry","tier","input","expect","requires_engines"}]}
stdout  {"id":"export-report.pdf","outcome":"pass","exit":0,"observed":"wrote report.pdf","engines_observed":["pdf-renderer"]}
```

- `outcome` is `pass`, `fail`, or `blocked`. The CLI decides the verdict, never the runner.
- Send logs to stderr. Any other stdout line, a duplicate or unknown ID, a timeout (`timeout_s`, 600 seconds by default), or a non-zero exit fails every scenario in that run.
- Put the observed error text in `observed`, because a `gap` is matched against it.
- List only engines that the run saw working. A pass without every `requires_engines` entry is a `FAIL`.

## Sign Receipts

- Create a key with `daedalus qa init --signer <id>`, then commit the printed entry to `signers` on the default branch. A pull request cannot authorize its own signer or a new signed lane, so land those first.
- The printed entry covers the `signed` lanes, or every lane when none is signed. Checkpoints and releases need a receipt for every lane, so add the `ci` lanes to the signer that runs them.
- Signing needs a clean tree before and after the run, so a runner writes its output outside the repository or to an ignored path.
- A receipt holds scenario IDs, states, and declared engine names. It never holds output.

## What Counts as Entry Proof

- Launch the built or installed product from an empty, disposable state. Ready means usable, not just a process that answers.
- Drive only an instance this run started, and clean up only what it started. Evidence survives the cleanup.
- Capture the action and the resulting state. For a CLI, keep the command, stdout, stderr, and exit code. For a UI, keep the accessibility snapshot and a screenshot, and look at the screenshot.
- Never accept an exit code or an error-free reply as the whole proof. Check that the outcome is correct for the input.
- Check side effects through a second read-only view, such as reopening the written file or fetching the stored record. Look for misattributed, noisy, duplicated, and leftover data.
- Where the feature has a cost, a default, or a status readout, check it against its bound, the documented default, and the real runtime state.
- Mock only an external system that production already isolates behind a boundary. Never mock the feature under test.
- For a `package` entry, import the published export path, not a source file.
- Report an unreachable entry point with the attempted action and the missing prerequisite. Never report it as proven through a different path.

**Negative control.** A scenario that was never seen failing proves nothing. Run it before the feature is wired, or in a scratch copy with the feature disconnected, and confirm that it fails for the expected reason. Never commit the broken copy.

## Maintain the Map

Run this sweep at a checkpoint or after large UI, CLI, or route changes:

1. Compare each `reach` entry with the current source, and look for user-facing surfaces the map does not list. Cite a concrete source path before calling one missing.
2. Drive every feature at least once. A clean source reading is not enough.
3. Sort what you find:

| Finding | Action |
|---|---|
| The map is wrong and the product is right | Fix the map |
| The product works and the runner cannot drive it | Fix the runner, then rerun |
| The product is broken | Report or fix the product, and leave the scenario strict |

4. End as `clean` (nothing to ship), `changed` (one PR of proven corrections), or `blocked` (name the exact blocker).

## Govern Gaps

A `gap` records a known missing product path. It is a debt with an owner, not a way to silence a failure.

- It needs an `owner` and an `expected_failure` with exactly one of `error` (literal text) or `pattern` (regular expression). `exit` is an optional extra and cannot be `0`.
- Copy the signature from the failure you observed. Prefer `error`, keep it specific to this missing behavior, and never use text that a crash, timeout, or missing dependency would also match.
- A card with an open gap cannot be `verified`, even when its other scenarios pass.
- A different failure is a `FAIL`. Investigate it instead of updating the signature to match.

| Runner outcome | Without a `gap` | With a `gap` |
|---|---|---|
| Pass | `PASS` | `CLOSED`, fails until the `gap` is deleted |
| Fail, signature matches | `FAIL` | `GAP`, allowed |
| Fail, signature differs | `FAIL` | `FAIL` |
| Blocked | `BLOCKED`, fails | `BLOCKED`, fails |

These changes need a new `changed` decision in the same PR that names the card or scenario: removing or renaming a scenario, shrinking its `cards` or `requires_engines`, lowering its `tier` or `core`, moving it from `signed` to `ci` proof, turning a `PASS` into a `GAP`, and adding `qa_exempt`. `grandfathered` lists cards that were already verified when QA was adopted. It can only shrink.

## Release Checklist: Live and Manual

Run this once per milestone or release candidate, not per PR.

- [ ] The full offline suite passes at the release commit.
- [ ] The `core` scenarios in the `live` and `manual` tiers are within `release_cap`. When over, cut to the journeys that matter most instead of raising the cap.
- [ ] The `live` budget is approved: model, scenario count, and maximum spend. Stop at the limit and report what did not run.
- [ ] Each `live` scenario used the real model or service, with no canned response or silent fallback.
- [ ] A person judged each `manual` scenario on the real build, with its `expect` text in view. An agent never answers the prompt for them.
- [ ] A Layer 2 [Live-Use Interrogation](./live-interrogation.md) covered all five axes on the release build from a clean state, with none left `blocked`. Every confirmed finding is fixed and has a permanent Layer 1 check.
- [ ] Visual journeys have captures of the key states and viewports, and someone looked at them.
- [ ] Every verdict names the release commit. A later change that affects a scenario makes its result stale.
- [ ] Every open `gap` is closed. `daedalus goal check --final` accepts only `PASS`, so an unfinished feature leaves the map through a recorded `changed` decision, not through a gap.

Only after that, run `daedalus goal check --final`.
