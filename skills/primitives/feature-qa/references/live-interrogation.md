# Layer 2: Live-Use Interrogation

Layer 1 replays known scenarios. Layer 2 finds the defects nobody wrote a scenario for, by using the product for real work and distrusting every clean result.

A shell pass is a verdict based only on "it exited 0 and printed a reply". It says nothing about whether the answer was right, what was written to disk, what it cost, or whether the screen told the truth.

## The Loop: Try It, Spot the Weird, Drill "Why?", Lock It In

1. **Try it.** Start the built or installed product from a clean, disposable home and give it a real, unscripted, end-to-end task. Good openers:
   - Run a real search on a real repository.
   - Initialize fresh storage, then look at what was created.
   - Send a one-word greeting, then inspect everything that happened.
   - Save something, correct it, delete it, restart, and ask for it again.
2. **Spot the weird.** Do not stop at exit 0 or a polite reply. Predict what a correct run should have written, cost, and displayed, then open the internal state and compare. Ask: "Doesn't that look weird? Why did it produce that?"
3. **Drill "why?"** Turn each answer into the next probe: change one input, toggle one setting, read one more table or log line. Stop when you can name the cause and show a probe that makes the symptom appear and disappear. Until then, report the cause as a hypothesis.
4. **Lock it into Layer 1.** Convert the confirmed finding into a permanent check (see [Feedback into Layer 1](#feedback-into-layer-1)).

Example chain:

```text
"hi" gets a friendly reply, exit 0
  -> 18,000 prompt tokens for one word? Why?
  -> The dumped prompt holds the same notes twice. Why?
  -> Raw notes and their summaries are both injected. Why?
  -> Originals are not marked as replaced. Mark them by hand, resend "hi":
     the count halves. That proves the missing mark, not who lost it. Why?
  -> The write log shows the summarizer saves its summary and never writes the
     mark, and no later step clears it. Add that write in a scratch copy: new
     summaries no longer double. Cause proven.
```

## Ground Rules

- Use only disposable state: a fresh home, config, database, and workspace copy. Never point a probe at a person's real data or a production service.
- Inspect through a read-only second view, such as a database shell opened read-only, a file listing, or a request log. Reading state through the feature under test proves nothing.
- Snapshot state before and after each task, so you can tell what this run wrote.
- Real models and paid services need an approved budget first: model, number of tasks, and maximum spend. Stop at the limit and report what was not tried.
- Keep transcripts, dumps, and databases outside git, and strip secrets from anything you quote.

## The Five Axes

Cover all five for each task. Give each axis one status and never skip one silently:

- `checked`: you inspected it. Cite the evidence and any findings.
- `not applicable`: the product has nothing of that kind, such as no stored state. Give the reason.
- `blocked`: it applies, but you could not observe it, such as missing access to the store. Name what is missing. A blocked axis is not covered, so it fails the release checklist until someone checks it.

### 1. Outcome and Answer Validity

Did it do what the user meant, completely and correctly? Check the answer against a source you verified independently.

- Ask for something whose answer you already know, and something that has no answer.
- Red flags: a fluent reply that dodges the question, 3 of 5 requested items with no warning, a search that misses a file you can see, a "done" with no change behind it, the right words about the wrong entity.

### 2. Persisted State and Side Effects

Open the actual database, files, indexes, caches, and logs that the run wrote. Read the rows, not only the row count.

| Hunt for | Example |
|---|---|
| Misattribution | User input stored under the assistant's role, or one user's action logged under another |
| Noise persistence | Generic explanations, boilerplate, or raw command dumps saved as durable records |
| Duplication and double injection | A raw original and its derived summary both stored or both injected, or a retry that writes twice |
| Leaks and orphaned state | A deleted record that returns after a restart or reindex, a stale lock, leftover temporary files |

### 3. Resource, Token, and Latency Sanity

Measure a trivial baseline, such as a one-word input or a query on a tiny workspace: prompt and context tokens, wall-clock time, query count, and files or rows scanned. Then ask whether a person would find the number reasonable for that task.

- A glaring anomaly is a `FAIL`, even when the final reply is correct.
- Red flags: thousands of overhead tokens for a greeting, a full-directory or unindexed scan that takes tens of seconds, one query per row, cost that grows on every turn with no new input.
- Use the documented budget when there is one. Otherwise record the measurement, compare it with the smallest cost the task needs, and explain the gap. Separate cold start from warm runs.

### 4. Out-of-the-Box Defaults and Setup Truth

Follow only the public setup steps, with no manual workaround, inherited environment variable, or leftover config. Then inspect what actually activated: storage backend, database, model or provider, and feature switches.

- Compare each one with the documented default.
- Red flags: a silent fallback to a flat file or in-memory store when a real database is the documented default, a feature documented as on that is off, a setup step that only works because of an earlier install.
- Every workaround you needed is a finding.

### 5. Observability and UI Truth

Compare every user-visible readout, including panels, sidebars, badges, status commands, and logs, with the runtime state you inspected.

- Change the state (switch, disable, delete, break), then check that the readout follows.
- Red flags: a sidebar with no active model label, an "enabled" badge while the engine was bypassed, a stale counter, a success message above an error in the log.

## Record Findings

Log one entry per finding:

```text
prompt/action:       sent "hi" on a fresh install
surface observation: friendly reply in 2 s, exit 0
internal state:      prompt log shows 18,000 tokens, every note present twice
why (root cause):    the summarizer never writes the replaced mark (proven by write log and scratch fix)
severity:            high, every request pays double
```

- **Severity:** `critical` for data loss, leaks across users, or an unusable core journey. `high` for a wrong result, corrupt state, or a serious cost anomaly. `medium` for a misleading readout or a default that differs from the docs. `low` for cosmetic issues. Raise it when the result hides the damage.
- Report clean axes with the evidence you inspected. "Looks fine" is not evidence.
- Interrogation findings are not receipts. They never replace or change a `daedalus qa` verdict, and a green Layer 1 never cancels a confirmed finding.

## Feedback into Layer 1

**Mandatory promotion:** every confirmed finding becomes a permanent Layer 1 scenario or a stricter assertion, landing with the fix. A finding is closed only when that check was seen failing on the broken behavior and passing on the fixed one.

| Finding | Assertion to promote |
|---|---|
| Wrong or partial outcome | The exact known answer, item count, or changed state |
| Misattribution, noise, duplication, leak | A state invariant: the record has role `user`, exactly one row exists, no record matches the noise, the deleted ID stays absent after a restart |
| Token, query, or latency anomaly | An upper bound on a fixed baseline task |
| Silent fallback | The backend or provider active after a clean start, plus `requires_engines` |
| False readout | The displayed value equals the runtime value, before and after a change |

- Make sure the check will run. `daedalus qa run` selects every `offline` scenario, but `live` and `manual` ones only when they are `core` and the scope is `release`. Promote to `offline` whenever possible. When only a `live` or `manual` check can prove it, it must be `core` and fit within `release_cap`. Otherwise keep the finding open and report that no automatic run covers it.
- The lane runner must evaluate the new assertion and report `fail` when it breaks. Text in `expect` alone checks nothing.
- Prefer deterministic counters (tokens, queries, rows scanned) to wall-clock time. When time is the defect, set a generous ceiling that the defect would still exceed.
- When only a real model shows the symptom, assert its deterministic cause offline, such as the assembled prompt or the stored record.
- Until the fix lands, follow the normal rules: an owned `gap` with the exact observed failure, or an open `FAIL`. Never loosen an existing scenario.

## Under a Read-Only Door

Under `fc`, `fw`, `fu`, or an audit, interrogate only when the caller asks for it or for an open-ended product audit. For a narrower request, report Layer 2 as not run. When it is in scope, run the same loop against disposable state or copies outside the repository. Report the findings and the proposed Layer 1 scenarios as text. Do not edit repository files, and confirm that `git status` is unchanged.
