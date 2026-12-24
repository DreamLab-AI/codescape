---
id: ADR-0004
title: A name is a stranger's text, and the server says who is connected
date: 2026-12-24
decision_status: proposed
implementation_status: complete
activation_status: inactive
supersedes: []
superseded_by: []
verified_commit:
owner: jjohare
review_trigger: P6 sign-in landing; a report that a real name is refused or altered; names used for anything but display
repo: codescape
---

# ADR-0004: A name is a stranger's text, and the server says who is connected

## Context
There is no sign-in, by the owner's decision (ADR-0002), so a person is called
whatever their browser says. The server took up to 128 bytes of anything: line
breaks, text that reverses its neighbours, letters nobody can see, and names one
character away from an agent's. It never said who was connected: someone who
closed the page stayed on the map for ten minutes, a late browser saw nobody who
was not moving, and a refused name was still shown to the person who chose it.

## Decision
- One function, `names::clean`, decides what a person's name may hold, for the
  events, voice and XR sockets alike: letters and digits of any script, single
  spaces, `-_.'`, at most 40 characters and two combining marks in a row.
  Everything else is left out. A name with no letter or digit is refused.
- A name is refused when it reads as an agent's, not only when it is spelt as
  one: case, spacing, punctuation and look-alike letters do not count. So is any
  name made like a session of a known family (`claude-` and a session number),
  whether or not that session has been seen. `Claude` and `Claude Adele` are
  people.
- `/ws/events` gains, additively, `you` (the name this client has, on connect
  and after every `hello`) and `people` (everyone connected and where they are,
  on connect and whenever someone comes, leaves or changes name).
- A person whose last connection closes leaves the map at once. Someone
  connected and idle still fades after two minutes and leaves the map after ten,
  but stays in the list.
- The browser makes up its name (`desktop-` and four random hex digits), keeps
  it in local storage and sends nothing else about the person or the machine.

## Consequences
Two people who choose the same name are one actor: they share a place on the
map, and the second to press push-to-talk is refused. Telling them apart needs
sign-in. A name proves nothing; the agent kind, which only ingest can give, does.
The look-alike table covers the Cyrillic, Greek and Armenian letters drawn like
Latin ones, not every resemblance in Unicode. Emoji are left out of names. An
older client ignores the two new messages.

## Verification
`cargo test --workspace --locked` (`names.rs`, `agents.rs`,
`tests/live_agents.rs`: `everyone_is_told_who_is_connected_and_who_has_gone`,
`a_name_is_cleaned_and_the_browser_is_told_what_became_of_it`) and
`cd client && npm test` (`presence.test.tsx`).
