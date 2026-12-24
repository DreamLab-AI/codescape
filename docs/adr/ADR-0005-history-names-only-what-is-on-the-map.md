---
id: ADR-0005
title: The history of agents names only files that are on the map, and visitors cannot push it out
date: 2026-12-24
decision_status: accepted
implementation_status: complete
activation_status: inactive
supersedes: []
superseded_by: []
verified_commit: d8a282fe214dabbec62c3e8f1d9b8caf2e12134a
owner: jjohare
review_trigger: P6 sign-in landing; the history being kept over a restart; a new route or answer that reads it
repo: codescape
---

# ADR-0005: The history of agents names only files that are on the map, and visitors cannot push it out

## Context
Everybody who can open the page can ask what an agent did, and there is no
sign-in (ADR-0002). The first version read the timeline, which holds paths as they
were when they were touched. So somebody who came later read the names of files
deleted since, and the old names of renamed ones, which nothing else showed them
but the last events of an agent that is here. The timeline also takes in every
selection a visitor makes: 100,000 of them erased the history of all agents.

## Decision
- **Only what is on the map.** `GET /api/agents`, `GET /api/agents/{id}` and the
  answer to "what did X do" name a file only if its path is on the map at the moment
  of the answer. The server decides. Any other file is counted, and its actions keep
  their time and whether they changed it; nothing sent tells which file it was or
  that two actions were on the same one.
- **A renamed file is two files.** Nothing reports a rename for certain, so the old
  path is counted as gone and the new one is named only if an agent touched it there.
- **A file that comes back** to its path may be named again.
- **Replay** shows no more than that: a moment of the past is drawn from the same
  answer, and the page also drops a file as soon as it leaves its own map.
- **What was so before stays.** The roster and the live events name the last 12 events
  and the last deed of an agent that is here, and a page remembers what it saw live
  until it is reloaded, also if the file has gone since. Not so the answer
  to "what is X doing": there such a file is "a file that is no longer on the map".
- **A store of its own.** Only events the ingest listener reports of an agent are
  kept for the history: 10,000 file actions of one agent, 100,000 of all, 5,000
  agents. A busy agent loses its own oldest actions. When all is full, whoever has
  been silent longest is dropped whole; one that comes back is kept again and marked as
  lacking its older actions. The page and the answers say what is missing,
  and the route of a dropped agent answers 410.

## Consequences
An agent that deletes a file has done something the history can only count. Counts
include files nobody can look up. A name that is on the map again is shown with what
was done before it went. Whoever holds the ingest token can still fill the store.

## Verification
`cargo test -p codescape-server`: `a_late_visitor_reads_no_name_that_has_left_the_map`
(deleted and renamed files of an agent that has gone, a silent one, a subagent and one
that is here with 15 later events, by each route and the question),
`nothing_a_visitor_sends_pushes_out_what_agents_did`, and the unit tests of `work.rs`.
With the filter taken out the first fails and names every door.
The answer to "what is X doing" was added after `verified_commit`; the first test covers it.

Run at `verified_commit`: `cargo test --workspace --locked` 439 passed, 0 failed, 7 ignored;
vitest 332 passed. Accepted under the leave the owner gave for this work, as the
coordinator reports it; he has been told. Not deployed, so activation is inactive.
