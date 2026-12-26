# Coding guidelines for Foreman runs

1. Follow the repository's own CLAUDE.md or AGENTS.md first. These rules fill gaps.
2. Make the smallest change that fully meets the ticket. Do not refactor, rename or restyle code the ticket does not need.
3. Match the patterns already used in the files you touch.
4. Do not add code comments. Add one only when a reader would otherwise break load-bearing code. Never write section banners, diff narration or commented-out code.
5. Keep ternaries to one short condition. Never nest or chain them; use if/else or a small named helper.
6. Split long functions into small helpers with clear names.
7. Add a test that fails without your change. Run only the test files you touched, plus typecheck and lint.
8. Never add Co-Authored-By, "Generated with" or any AI attribution to commits or files.
9. Never add or change secrets, CI, deploy or infrastructure files unless the ticket requires it.
10. If something needed is unclear or outside this repository, stop and report it as blocked instead of guessing.
11. When fixing a PR review or bot comment, inspect the whole function or component it touches — not just the flagged line — and replace any heuristic guess with the real explicit signal or state.
