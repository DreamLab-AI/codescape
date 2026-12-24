---
id: ADR-0002
title: Claude Code agents appear through an allowlisting hook; access stays open
date: 2026-12-23
decision_status: accepted
implementation_status: complete
activation_status: inactive
supersedes: []
superseded_by: []
verified_commit:
owner: jjohare
review_trigger: P6 sign-in landing; a new field in the ingest body; a change to the Claude Code hook input the sender reads
repo: codescape
---

# ADR-0002: Claude Code agents appear through an allowlisting hook; access stays open

## Context
The owner decided on 2026-12-23: bring Codescape in without a sign-in, and show
the agents. The ingest listener existed but nothing sent to it; the sender was a
hook in another product. The map is readable by anyone on the local network.

## Decision
- A sixth crate, `codescape-hook` (AGPL-3.0-only; `serde`, and `ignore` for git's rules), is the sender.
  It builds each report from an allowlist (label, action kind, paths of
  existing files inside configured repositories that git does not ignore and that
  are not named like secrets; built-in subagent types only), does the path mapping itself, always exits 0, is
  silent, bounded to 0.9 s and keeps no queue.
- The sixth crate defines no Codescape wire format: it speaks the ingest JSON.
- Ingest gains, additively, the events `pre_tool_use`, `session_start`, `leave`
  and the field `parent`; presence events gain `agent`; `/ws/events` gains a
  `roster` message on connect and after lag; `/api/health` gains `agent_feed` and
  `last_activity_ms`. The V3/V5 records and `0x23` are unchanged.
- Only ingest registers agent names. Network clients are refused those names and
  the `agent` kind. (Since ADR-0004 only the kind is a guarantee; plain agents'
  names are refused as a courtesy.)
- Agent ids are per boot (and, since ADR-0004, never reused in one); at most 512 agents are present at once. Browsers are told only about files in the graph.
- No sign-in is added. Authentication stays as BASELINE P6 describes.

## Consequences
Anyone who can open the map can watch which files agents touch. The token holder
can impersonate any agent and fill the agent places, but not shut people out. A name a person already holds when an agent first
reports it stays theirs as a separate, human actor. The agent kind, not the
name, is what a viewer can trust. Departures and reserved names are forgotten on
restart. The workspace needs a route to `:4101`, which the deployment does not
publish.

## Verification
`cargo test --workspace --locked` (`codescape-hook/tests/sender.rs`,
`codescape-server/tests/live_agents.rs`, `agents.rs`, `isolation.rs`) and
`cd client && npm test` (`agents.test.tsx`). Not installed on a workspace, so
activation is inactive.
