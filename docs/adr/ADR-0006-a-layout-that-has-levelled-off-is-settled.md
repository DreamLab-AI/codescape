---
id: ADR-0006
title: A layout that has levelled off is settled
date: 2026-12-29
decision_status: accepted
implementation_status: complete
activation_status: inactive
supersedes: []
superseded_by: []
verified_commit:
verified_paths: [crates/codescape-layout/src/lib.rs, crates/codescape-layout/src/cpu.rs]
owner: DreamLab-AI
review_trigger: A change to the integrator, to `settle_energy`, or a graph that rests while it is visibly still sorting itself out
repo: codescape
---

# ADR-0006: A layout that has levelled off is settled

## Context
An engine was settled when the mean squared speed of its bodies stayed at or below `settle_energy`
(0.05) for five steps. Not every graph gets there. On 2026-12-29 one of ten graphs on a server, with
27,246 nodes, stood level at 0.058 and had been stepped for a day: 21 million steps, where the other
nine had settled after 102 to 8,299. The server used four processor cores and about 40 % of a graphics
card with nobody connected, and the other programs on that machine paid for it.

## Decision
1. The energy is averaged over windows of `level_window` steps (2,000, about 8 s at 240 Hz). After three
   windows in a row (`LEVEL_WINDOWS`) with none lower than the lowest before them, the layout is settled.
2. The first rule stays, and either is enough. `level_window` 0 turns the second off.
3. A load, a delta or a change of focus starts both counts again.
4. `settle_energy` is not raised instead: a graph can level off above any limit, and a higher one would
   stop the others early.

## Consequences
- Every layout comes to rest, and then costs nothing until something changes.
- A graph that levels off rests at the earliest after four windows, about 33 s, and again after each edit
  or focus.
- A layout that would have found a lower energy after 6,000 steps without progress stops before it does.

## Verification
`cargo test -p codescape-layout`: `a_layout_that_levels_off_above_the_limit_settles` feeds the shape seen
(level at 0.058) and also shows that it never settles with the rule off;
`a_layout_whose_energy_still_falls_goes_on` and `a_window_or_two_without_a_new_low_do_not_settle` are the
controls; `a_change_of_focus_starts_the_count_again`. Both engines count in the same place
(`State::record_energy`). Not yet shown: the graph above at rest on the server it was seen on.
