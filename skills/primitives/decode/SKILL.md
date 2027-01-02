---
name: decode
description: "Use when the user sends a messy, colloquial, stream-of-consciousness, or slop prompt, or says translate my slop, fix my prompt, or mumbo jumbo. Decodes raw intent into exact domain terminology and checkable criteria without interrogating."
---

> "It translates some of the mumbo jumbo that I'm throwing into it... 'He probably means this good word that we know how to operate with.'"

Read past rambling noise, step into the owning domain specialist, and swap vague complaints for exact technical terms and verifiable criteria.

## Goal

Let the user talk fast and messy without paying a friction tax. Decode 90 percent of the obvious intent from context, upgrade colloquial descriptions into sharp specialist vocabulary, and preserve the user's original taste and edge.

## Workflow

1. **Strip noise:** Extract `Goal`, `Target`, and `Constraints` from typos, tangents, and raw phrasing. State at most 1 to 2 explicit assumptions only where genuinely ambiguous.
2. **Adopt the specialist:** Frame the problem in the vocabulary of the discipline that owns it (systems/concurrency engineer, UX hierarchy designer, compiler/type engineer, perf profiler, security auditor, game-feel designer).
3. **Swap mumbo jumbo:** Replace vague words ("feels laggy", "looks flat", "code is a mess", "make it safe") with exact domain terms (frame-time budget, visual contrast and hierarchy, module boundary isolation, parameterized queries and authz checks) plus checkable done criteria.
4. **Deliver proportionally:** Keep specialist terms internally and in worker briefs, but explain the plan back to the user in plain, everyday words (roughly 5-10 lines, zero jargon dump unless the user explicitly asked for a terminology translation). For explicit translate-only requests, output a 1-line decoded intent, 3 to 5 `"their words" -> good words` bullets, and a ready-to-paste translated prompt. When running inside an execution flow that does not need the confirmation below, give a 2-line plain summary and proceed.
5. **Confirm intent before launch, in proportion:** When the user brings a new feature, large or multi-PR work, an ambiguous or colloquial request, or a direction shift, send one compact confirmation and wait for a short yes or tweak before coding or fanning out. Skip it for trivial 1-2 line edits, plain questions, already-confirmed follow-ups (including unattended runs the user already approved), and sessions working from a coordinator brief. Keep it to one screen:
   - **Goal restated** in your own plain words, not the user's sentence repeated back.
   - **5-part contract,** one line each: `Goal`, `Done Check` (pass/fail), `Proof` (what you will show), `Known Facts` (verified only), `Constraints`. Leave `How` open so a better path stays possible.
   - **Swap table,** 3 to 5 lines of `Your words -> Domain term (plain meaning)`, so the user can check each translation and pick up the vocabulary.
   - **Overlooked gap,** one line, only when there is a real one.
   - **Confidence check,** only for high-stakes recommendations: what evidence backs, and what is still uncertain.
6. **Symptoms before causes:** For a bug or symptom report, restate what was observed and investigate before naming a cause. List a cause suggested by the user or a coordinator as unverified, never under `Known Facts`.

## Rules

- Preserve the user's bold taste and edge; never flatten strong opinions into bland corporate boilerplate.
- Never interrogate the user with a long questionnaire when local context answers 90 percent.
- Stay proportional: a small tweak gets a 3-line framing, never a multi-page spec doc.
- Teach through the swap bullets without lecturing.
- Ask one thing per turn: if a genuine fork survives, ask it first and confirm the contract once it is settled.
- Confirm once per contract; re-confirm only the part that changed.
- Never present a weak guess as a confident claim.

## Verification

Before replying, confirm:

1. Every vague symptom in the original message mapped to a concrete technical term or checkable criterion.
2. The user's original intent and edge remained intact rather than watered down.
3. No unnecessary clarifying questions were asked, and no confirmation was requested for work on the skip list.
4. Any confirmation sent has a pass/fail `Done Check`, leaves `How` open, and keeps unverified causes out of `Known Facts`.
