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
- One door, `names::People::take`, for every socket: the name in the events URL,
  a rename, the voice URL and the XR display name. It cleans first and judges
  only what is left.
- Clean: Unicode NFKC, then letters and decimal digits of any script, their
  combining marks (at most two in a row, on a letter), single spaces and `-_.'`
  with the typographic apostrophe, 40 characters in all. Everything else is
  left out, including letters and marks that are drawn as nothing. A name with
  no letter or digit is refused.
- Compare as it is read: the confusable skeleton of Unicode TS 39, on which case,
  spacing, punctuation, accents and `I`/`l`/`i` make no difference.
- Refuse what reads as an agent's name, or has a known family followed by a
  session number anywhere in it, whatever comes after (`claude-7b2c.`,
  `claude 7b2c jr`). `claude` is a known family before any agent has been heard
  of. `Claude` and `Claude Adele` are people.
- Refuse, naming the other, what reads as the name of somebody connected but is
  spelt otherwise (`ann b` while `Ann B` is here). The same spelling, once
  cleaned, is the same person: another window, or a connection the server has
  not missed yet. A page may respell its own name.
- Refuse the names the server gives out (`guest-7`, `voice-7`) and what reads like
  them, except to the page that has it, known by the random key its sockets share.
  `guest-of-honour` is an ordinary name.
- What a refusal does: a new events connection becomes a guest and is told why; a
  rename leaves the old name and says why; voice is refused before the upgrade
  (403, or 409 for a name in use); an XR member keeps its place and is called by
  its key, or as a guest, because its protocol has no message for this.
- The tables are those of `unicode-normalization` 0.1.22 (already in the lock
  file), `unicode-properties` 0.1.5 and `unicode-security` 0.1.3, pinned exactly.
  A table of our own missed letters and let through symbols.
- `/ws/events` gains, additively, `you` (the name this client has, on connect
  and after every `hello`) and `people` (everyone connected and where they are:
  on connect, after a client has missed events, and when someone comes, leaves or
  changes name, at most every 300 ms and always with the final state).
- A person whose last connection closes leaves the map at once, and an answer
  that comes after that does not put them back. Someone connected and idle still
  fades after two minutes and leaves the map after ten, but stays in the list.
- An address may open 60 sockets at once and then 10 a second; past that it gets
  429 and the page tries again.
- The browser makes up its name (`desktop-` and four random hex digits), keeps
  it in local storage and sends nothing else about the person or the machine.

## Consequences
Two people who choose the same spelling are one actor: they share a place on the
map, and the second to press push-to-talk is refused. Anyone can do that on
purpose, and telling them apart needs sign-in. A name proves nothing; the agent
kind, which only ingest can give, does. An XR member's key is claimed, not
proven, until P6.

Reading alike is judged generously, so some honest names are refused while the
other is here (`Ali` and `All`), and `Claude 2024` always is. It is not
complete either: TS 39 lists confusable characters, not every resemblance, and a
name is not judged again when an agent of that name arrives later. Emoji are
left out of names. Everyone behind a proxy that `--trust-proxy` does not name
shares one address and one connection limit. An older client ignores the two new
messages.

## Verification
`cargo test --workspace --locked` (`names.rs`, `agents.rs`,
`tests/live_agents.rs`: `every_door_makes_the_same_of_a_hostile_name`,
`a_guest_keeps_its_name_for_its_own_voice_and_nobody_else_can_take_it`,
`a_closed_page_does_not_come_back_with_its_last_answer`,
`a_browser_that_fell_behind_is_told_again_who_is_here`,
`a_flood_of_connections_is_bounded_and_told_in_a_few_messages`,
`everyone_is_told_who_is_connected_and_who_has_gone`) and
`cd client && npm test` (`presence.test.tsx`, `pushToTalk.test.tsx`).
