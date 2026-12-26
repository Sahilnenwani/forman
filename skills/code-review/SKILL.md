---
name: code-review
description: "Review changes along two axes: Standards (coding conventions and Fowler code smells) and Spec (requirements match and scope creep)."
---

Two-axis review of the diff between `HEAD` and a fixed base ref:

- **Standards**: does the code conform to this repo's documented coding standards and avoid code smells?
- **Spec**: does the code faithfully implement the originating ticket / spec without missing cases or scope creep?

## Standards baseline

Check documented repo standards first (the repo overrides everything). On top of that, check for Fowler code smells as judgement calls:

- **Mysterious Name**: rename functions, variables, or types whose name hides what they do.
- **Duplicated Code**: extract shared logic shapes used in more than one hunk or file.
- **Feature Envy**: move logic onto the module whose data it reaches into most.
- **Data Clumps**: bundle parameters that always travel together into one type.
- **Repeated Switches**: replace repeated `switch`/`if` cascades with one map or helper.
- **Speculative Generality**: delete abstractions, parameters, or hooks that the ticket does not need.
- **Middle Man**: cut pass-through wrappers and call the real target directly.

## Spec check

1. List every requirement from the ticket and check whether it is Met, Partial, or Missing.
2. Flag behaviour in the diff that the ticket never asked for (scope creep).
3. Flag implemented requirements where edge cases produce wrong outcomes.
