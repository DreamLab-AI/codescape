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
review_trigger: P6 sign-in landing; a report that a real name is refused or altered; names or browser tokens used to permit anything
repo: codescape
---

# ADR-0004: A name is a stranger's text, and the server says who is connected

## Context
There is no sign-in, by the owner's decision (ADR-0002), so a person is called
whatever their browser says. The server took up to 128 bytes of anything, never
said who was connected, and knew an actor by its name: two people of one name
were one, and typing a name made you its owner. Two attempts to refuse names
that look like somebody else's still let imitations through and refused honest
people. No rule about looks is ever complete, so nothing may depend on one.

## Decision
- **The kind is the guarantee.** An actor is an `agent` because the ingest
  listener reported it and `human` because it came over a socket. The server
  sends the kind; no name, and no field a client sends, changes it. Wherever the
  page shows a name, the kind is shown beside it by something that is not text from the
  name: a sign for a person or an agent, a pill or a square tag on the map, a dot
  or a bar on the timeline, and a word for a screen reader. Answers, drawn or
  spoken, say `agent` or `person` first and put the name in quotation marks that
  no person's name can hold. The XR room is the exception: its protocol has names
  and no kind, and only people can join it.
- **A browser is a person.** A page makes 128 random bits once, keeps them in
  local storage and sends them in its first message on the events and the voice
  socket, never in an address, which proxies write down. The same token is the same
  actor over windows, reloads, voice and new names, until the server restarts or has
  forgotten it. The server keeps a digest in memory only, and neither
  logs the token nor sends it to anybody. A connection without one, from an older
  client, is a person for as long as its page is open: the page's random session key
  joins its voice to it. Without that key each connection is somebody. An XR member
  keeps XR's own id, the public key it claims.
- **An actor id is one actor.** Browsers keep the past by actor id, so an id is never
  given twice in a run of the server. Ids are 26 bits wide in the position record
  (32 in events). People count up through the upper half, 33.5 million; agents
  through the million below; nodes count up from 1. When a range is used up, new
  people still see the map but are told that they are not listed, voice is refused,
  and new agents are dropped with a warning, until a restart. For people, one address
  at its limit of 10 connections a second needs 39 days for that. For agents it takes
  the ingest token and access to its port: at the 100 events a second that ingest takes,
  each from a made-up session, the million would be gone in 2.9 hours. So only 1,024 new
  sessions and subagents are taken at once and two a second after that, which makes it
  six days. An agent dropped by this comes in with its next event. `hello` carries `boot`, random for each run; when it
  changes, the page drops actors, history, captions and whom it followed.
- **A name in a question** (`follow claude`, `what is Ann doing`, typed or spoken)
  is resolved by the server: the server's number (`Ann 2`), then the exact name or
  number 1 for whoever has none, then one that reads the same, then one that contains
  it; of equals, agents before people and a session before its subagents. A person
  called exactly `claude` does not take that name from `claude-3f9a`, nor one called
  `Ann 1` from the first Ann: both are listed. An agent silent for ten minutes is no
  longer meant, as it is off the map and the list by then, and a session that ended
  without a word would make every later `claude` ambiguous.
  If more than one is left it lists them with kind and number and chooses none. The
  answer says whom it took, and carries the ids (`actors`).
- An events or voice socket with `?hello=1` that does not introduce itself within
  ten seconds, or says something else first, is closed, and is sent nothing before.
- **This is not a sign-in.** The token says "the same browser as before" and
  nothing about who is using it. It permits nothing.
- **No name is refused for being like another person's.** People whose names have
  one confusable skeleton (Unicode TS 39; case, spacing, punctuation and marks
  aside) all keep them, and all but one get a number from the server
  (`actor_number`), the lowest that is free. It is kept for ten minutes after they
  leave. It is a field of its own and drawn as a plate, so a typed `Ann · 2` is
  not like it. A miss or a false hit of the comparison costs a number.
- **A courtesy for agents.** A name that reads as the label of an agent that is
  here, or is `claude-` and at least four hex digits, is refused, to avoid mix-ups.
  Other names that suggest an agent are taken, and shown as a person's.
- **Cleaning keeps honest names whole.** NFC, then letters, numbers and marks of any
  script, single spaces, hyphens, stops, apostrophes, geresh and gershayim, and the
  middle dots of Catalan and Japanese; 40 characters in all, at most four
  nonspacing marks on a letter and none twice. Left out: control, format, line and
  private-use characters, whatever is ignorable or drawn as nothing (U+16FE4
  too), symbols. ZWNJ and ZWJ stay between letters of scripts that are spelt with
  them. NFKC is used only to compare. Names are isolated where they are drawn, so
  that a right-to-left one moves nothing beside it.
- One door for every socket, `AppState::name`. Who brings no usable name, or an
  agent's, is let in as `guest` and told why; a refused rename leaves the old name.
  An older page asking for voice under an agent's name gets 403, and an XR member is
  called by its key, as its protocol has no message for this.
- `/ws/events` gains, additively, `you` (name, number and actor id of this client),
  `people` (everyone connected and where they are: on connect, after a client has
  missed events, and when someone comes, leaves or changes name, at most every
  300 ms and always with the final state), `actor_number` on a person, and
  `browser` in `hello`. `?hello=1` says that the first message will be one.
- A person whose last connection closes leaves the map at once. Someone connected
  and idle fades after two minutes and leaves the map after ten, but stays in the
  list.
- An address may open 60 sockets at once and then 10 a second; past that it gets
  429 and the page tries again.

## Consequences
Anybody may be called what somebody else is, and is then a different actor with a
number. Whoever takes a name first has it without one, so a stranger can cost Ann
a number, and can make a name ambiguous: `follow Ann` or `follow claude` then
lists several and follows none until more of the name, a number, or a press in the
list says which. Someone called `Ann 1` can even leave the first Ann to be chosen
in the list only. A stranger cannot take her id, her past or whoever follows her,
nor be followed in her place without the answer saying whom it took. The number
says that there are several, not which of them is the one you know: that needs
sign-in.

Whoever can read a browser's local storage can be that browser here, and so can
whoever reads the token on the way: over plain HTTP it can be read and replayed, so
serve anything but loopback over https. Clearing the storage makes a new person, and
where storage is blocked every page load is one. The server remembers 4,096
browsers and forgets the longest gone first, who are then new people when they come
back. That many and the people connected are also the bound for a number. Ids of
people are per boot now; an `actors.bin` from before is no longer
read and may be deleted.

Behind one address (a proxy that `--trust-proxy` does not name, or a shared
network) everybody shares one connection limit: a stranger who opens 20 a second
there leaves the others about a quarter of their attempts. The token cannot lift
this, as it arrives after the handshake that the limit is for. Name the proxy with
`--trust-proxy` so that each client counts by itself.

The tables are not of one Unicode version. `unicode-security`,
`unicode-properties` and `unicode-script` are at 18; `unicode-normalization` is held
at 0.1.22 (Unicode 15) by an exact pin in `graphicle`, and Cargo takes one 0.1
version only. A character newer than that is kept but not composed, which can cost
a number. Raising the pin there is the remedy.

Emoji are left out of names.

## Verification
`cargo test --workspace --locked` (`names.rs`, `people.rs`, `meant.rs`, `agents.rs`,
`tests/live_agents.rs`: `every_door_makes_the_same_of_a_name`,
`nobody_gets_the_id_of_somebody_who_was_here_before`,
`a_name_means_the_agent_before_a_person_and_several_are_listed`,
`a_page_that_says_it_will_introduce_itself_gets_nothing_until_it_does`,
`an_older_page_and_its_voice_are_one_person`, `coming_in_is_no_activity`,
`a_plain_command_goes_beside_a_question_to_the_model`,
`two_anns_are_two_people_and_a_squatter_costs_ann_a_number_at_most`,
`a_browsers_token_is_told_to_nobody_and_written_nowhere`,
`an_answer_says_who_is_an_agent_whatever_they_are_called`,
`a_network_client_cannot_pass_itself_off_as_an_agent`,
`a_closed_page_does_not_come_back_with_its_last_answer`,
`a_browser_that_fell_behind_is_told_again_who_is_here`,
`a_flood_of_connections_is_bounded_and_told_in_a_few_messages`,
`everyone_is_told_who_is_connected_and_who_has_gone`) and
`cd client && npm test` (`presence.test.tsx`, `pushToTalk.test.tsx`,
`session.commands.test.ts`).
