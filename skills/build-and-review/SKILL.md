---
name: build-and-review
description: Unified engineering workflow for writing, fixing, and reviewing code across every Foreman run. Combines repo architecture and house patterns, small test-first changes, checking before calling work done, and adversarial self-review with comment hygiene. Always read and follow on every ticket run, PR fix round, and review pass.
---

# Build & Review Playbook

Follow every phase in order on **initial ticket runs, PR review fix rounds, and code reviews**. Do not skip phases during fix rounds — most production and bot-caught regressions happen in fix rounds.

## Phase 1 — Orient & Anchor (Before Editing Anything)

1. **Read the source of truth first** — never guess unseen code:
   - Read the repo's `CLAUDE.md` / `AGENTS.md` and Foreman's coding rules (global, repo, and per-ticket overrides).
   - Read the repo architecture in your instructions (`README.md`, `patterns.md`, `database.md`, `architecture.md`) and any **adopted** architecture improvements.
   - Open every file you plan to touch in full, plus 1–2 sibling files doing the same kind of work.
2. **State intent and invariants** (log `understanding` and `purpose` to the work journal before editing):
   - Write the ticket or review goal in one plain sentence.
   - List the discrete acceptance criteria and invariants that must hold after the change.
   - If the requirement is genuinely ambiguous or requires a risky product/data decision, stop and ask a human (`status: "question"`). Never invent behaviour.

## Phase 2 — Design the Seam & Match House Patterns

1. **Follow existing repo patterns first:** Match `patterns.md` and sibling files for folder structure, naming (files, functions, components, hooks, types, routes, DB fields), function length, conditional style, error handling, logging, and testing.
   - **Do NOT** refactor unrelated code or apply unadopted architecture suggestions unless the ticket explicitly asks for it.
   - **Do** apply any suggestion listed under `Adopted architecture improvements`.
2. **Keep blast radius minimal and modules deep:**
   - Make the smallest clean change that fully meets the ticket.
   - Keep ternaries to one short condition (`a ? b : c`). Never nest or chain ternaries; use `if`/`else` early returns or a small named helper.
   - Split long or multi-stage functions into small, single-purpose helpers with clear names.
   - **Explicit signal over heuristic guesses:** Never guess user intent or domain state with fragile regexes, text similarity, or length ratios when an explicit event, selection, or state field exists.

## Phase 3 — Failing-First Feedback Loop (Red → Green)

1. **Build a tight, deterministic loop first** (unit/integration test at the real call-site seam, or exact repro command).
   - For bugs or PR review findings: write a test that **fails on the current code for the exact reported symptom** before changing production code.
   - Watch it fail (Red).
2. **Implement the minimal fix** to make it pass (Green).
3. **Never weaken checks:** Never skip tests (`.skip`), isolate them (`.only`), delete test cases, or disable lint/type rules to pass.

## Phase 4 — Widen the Family & Trace Every Path

A bug or requirement rarely lives at only one call site. Before declaring the edit done:

1. **Follow every changed symbol:** Grep the repository for every field, flag, event, helper, or state you added or changed. Inspect every writer, reader, and mount point — fix sibling sites or document why they do not apply.
2. **Trace high-risk failure modes:**
   - **Async & lifecycle:** What happens if the caller goes away (a component unmounts, a client disconnects) or a newer request supersedes an `await`? Prevent stale writes and post-unmount side effects.
   - **UI state leftovers:** When adding a loading, empty, error, or unavailable state, verify old content does not keep rendering underneath, inert controls are actually disabled, and dynamic status changes are accessible.
   - **First run vs steady state:** Verify initial load applies the same filters/guards as updates, handle duplicate/conflicting keys in one payload, and never assume external IDs change across rebuilds.
   - **Data & boundaries:** Check null, empty, zero, boundary lengths, DB migrations/constraints, and auth/tenant checks.
   - **Security:** Never log, commit, or expose secrets, tokens, or PII; validate untrusted input at boundaries.

## Phase 5 — Adversarial Self-Review & Comment Hygiene

Run this pass on your **full `git diff`** (both initial runs and every fix round) before you finish:

1. **Axis 1 — Spec & Intent:** Re-read every ticket requirement or review finding. Confirm each is met with zero unrequested scope creep.
   - When handling **PR review / bot comments**: check every finding against the real code (reviewers can be wrong). Fix valid ones across the whole family; for invalid/out-of-scope ones, write a clear technical reply citing the exact code path.
2. **Axis 2 — Correctness & Standards:** Try to break your own diff with adversarial inputs (nulls, races, retries, empty lists, error paths). Check naming, function length, simple ternaries, and alignment with `patterns.md`.
3. **Comment & hygiene trim (added/modified lines only):**
   - Inspect every added comment (`git diff | grep -E '^\+\s*(//|#|/\*)'`). Follow the repository's own rules for comments and docstrings. Where it has none, the default is **zero added comments**.
   - Unless the repository's rules ask for them, delete comments that restate the code, narrate the diff (`// updated`, `// new`), add section banners, duplicate type signatures in JSDoc, or leave commented-out code.
   - Keep a one-line comment **only** when removing it would likely cause someone to break load-bearing code (external quirk, subtle invariant). Never touch pre-existing comments unless your change made them factually wrong, and never strip lint/TS pragmas (`eslint-disable`, `@ts-expect-error`, etc.).
   - Remove all debug leftovers (`console.log`, `debugger`, `.only`, `[DEBUG-...]`).
   - Confirm zero AI attribution (`Co-Authored-By`, `Generated with`) anywhere in your changes.

## Phase 6 — Verification Before Completion (Evidence Only)

**Evidence before claims, always.** Never say "should pass" or rely on an earlier run after editing code.

1. Run the repository's **real** checks from `README.md` / `.github/workflows/*` **one command at a time**:
   - Typecheck (`tsc --noEmit` or project equivalent)
   - Lint and format check (matching CI, not just a filtered subset)
   - Tests covering every changed file and new regression test
2. If anything fails, fix the root cause and re-run from scratch until green.
3. Record exact commands run and any check that could not run (with reason) in `result.json`, plus fill in `selfReview` honestly.
