# BASELINE: Codescape

The [2026-12-28 scoped review](adr/ADR-0001-extraction-from-visionclaw.md#scoped-external-review-note-2026-12-28)
reads four statements of an external review against the source: access is open
with no other mode, presence does not verify who joins, an explicit
typed-decision endpoint is not tested for being local, and the VisionClaw pin it
reports is no longer the pin. Source reading only; the items are under
*Open items*.

The [2026-11-03 presence repair](adr/ADR-0001-extraction-from-visionclaw.md#presence-repair-2026-11-03)
enforces current membership before relaying and separates roster control from
lossy poses, closing a peer explicitly if its control queue cannot keep up.
The topology's repository/revision metadata identifies its graph snapshot.
Local source and test closure does not establish deployment.

The [2026-11-02 scoped review](adr/ADR-0001-extraction-from-visionclaw.md#scoped-external-review-note-2026-11-02)
records open presence membership and roster-delivery gaps. These are source
observations at the declared revision, with no new deployment or phase-gate
claim. The isolation and licence boundaries remain unchanged.

> Living governing document. Its *Invariants* section is the compliance surface. Amend it only together with a record in [`adr/`](adr/README.md), in the same change.

**Status (2026-10-18).** The code is imported from VisionClaw `cac36a028` (on `main`, range `b63068e3d^..cac36a028`; ADR-0001). Citations below are paths and lines in this repository.

## Purpose and scope

Codescape is a near-real-time 3D view of a codebase that humans and agents share. It extracts a code graph (graphicle), lays it out (CPU Barnes-Hut or CUDA), streams positions on the frozen V3/V5 wire to a desktop client and to the Godot XR client (unchanged wire; the client's Codescape mode is VisionClaw ADR-2143 A6), shows who is touching what from agent activity hooks, and takes push-to-talk voice and typed commands that are parsed into typed commands before anything runs.

Out of scope, permanently: any knowledge corpus, ontology, memory store or knowledge route. Codescape is a code-work tool.

## Crate DAG

```mermaid
flowchart BT
  model[codescape-model<br/>MIT OR Apache-2.0]
  collab[codescape-collab<br/>MIT OR Apache-2.0]
  ingest[codescape-ingest<br/>AGPL-3.0-only]
  layout[codescape-layout<br/>AGPL-3.0-only]
  server[codescape-server<br/>AGPL-3.0-only]
  hook[codescape-hook<br/>AGPL-3.0-only<br/>no codescape dependency]
  wire[visionclaw-wire<br/>crates.io, MIT OR Apache-2.0]
  graphicle[graphicle<br/>git rev 003f9360, Apache-2.0]
  cust[cust 0.3.2<br/>feature cuda]

  wire --> model
  model --> collab
  model --> ingest
  graphicle --> ingest
  model --> layout
  cust -.-> layout
  model --> server
  collab --> server
  ingest --> server
  layout --> server
```

Arrows point from dependency to dependent. Rules:

- `codescape-model` and `codescape-collab` are I/O-free and permissively licensed; they depend on nothing AGPL and on nothing that does I/O. `cargo tree -p codescape-model` and `-p codescape-collab` show no graphicle.
- `codescape-ingest` is the only crate that depends on graphicle, and no graphicle type crosses its public API.
- `codescape-layout`'s `cuda` feature depends on `cust` only; the PTX is read at runtime from `CODESCAPE_PTX_DIR`. (In VisionClaw it once depended on `visionclaw-gpu` for compiled-in PTX; that edge was removed before import, ADR-2143 A5.)
- `codescape-server` holds every network adapter.
- `codescape-hook` (ADR-0002) is the sender run by agents' hooks. It depends on no other member and posts the ingest JSON; it introduces no wire format, and a Codescape wire format remains forbidden.

## Wire mapping

Codescape produces VisionClaw's frozen V3 record (52 bytes) inside V5 envelopes (`1 + 8 + 52n` bytes) on `/ws/positions`, and the same frames through `/wss` emulation for the XR client. The record layout and its fixtures come from `visionclaw-wire`.

| V3 field | Offset | Code-graph meaning |
|---|---|---|
| `wire_id` | 0 | interned 26-bit id; actors add `AGENT_FLAG` `0x8000_0000`; code nodes carry no flag bits; bit 29 stays free |
| position `x,y,z` | 4 | layout output |
| velocity `vx,vy,vz` | 16 | layout output |
| `sssp_distance` | 28 | BFS hops from the focused node |
| `sssp_parent` | 32 | BFS parent towards the focused node |
| `cluster_id` | 36 | crate or top-level directory |
| `anomaly` | 40 | activity heat, 0..1 |
| `community_id` | 44 | Leiden community, stable-matched across recomputes |
| `centrality` | 48 | importance, 0..1 |

Other frames: `0x23` agent action with the existing `AgentActionType` values; `0x34` acks pace the sender; `initialGraphLoad` (text) carries file-tier topology to XR; `0x43` pose frames on `/ws/presence`. Topology, selection, captions and query results are JSON on `/ws/events`.

## What is mapped, and the two views

(ADR-0003) A file is mapped when git does not ignore it, its name does not look like a secret, and either graphicle parses it or its kind is listed in `crates/codescape-ingest/src/plain.rs`. Configuration files are mapped only with `CODESCAPE_SHOW_CONFIG_FILES` (default off): otherwise no answer names one, nor anything that refers to one, and they are counted in `coverage.configuration`. Build manifests are listed by an exact list of names. GDScript is parsed here (`godot.rs`). What is left out is counted in `/api/health` and shown in the legend.

Vendored, minified and generated files (`origin.rs`) are mapped but belong to community 0 with no importance, so they shape neither groups nor colours. A link between two files is dropped where it cannot be real: no manifest declares the dependency between their repositories or crates, or one language cannot name the other (`packages.rs`). `GET /api/graph/estate` serves repositories, their dependencies and file origins.

The desktop opens on the **map** (`client/src/map/`): positions worked out in the browser from paths and file lengths, never sent or stored. The **graph** view shows the streamed layout. Both use the same ids, selection, agents and commands. The canvas is drawn only when something it shows has changed (`client/src/scene/redraw.ts`).

## Agents

Coding agents appear through [`codescape-hook`](AGENT-HOOK.md) and the ingest listener (ADR-0002). Ingest is the only source of the `agent` kind. A session and its subagents are separate actors with per-boot ids; `leave` removes a session with its subagents, and ten minutes of silence removes anyone. At most 512 agents are here at once, so people always have room. New sessions and subagents are taken 1,024 at once and then two a second, because each uses up an id (ADR-0004). A browser that connects or has missed events receives a `roster`. `/api/health` reports `agent_feed` and `last_activity_ms`. Viewing needs no sign-in (owner decision, 2026-12-23), so the sender's allowlist is the privacy boundary.

What an agent did is kept in memory (`work.rs`), apart from the timeline, back to the start of the server at most: the last 10,000 file actions of an agent, and 100,000 of all agents of a repository, 5,000 agents at most. When that is full, whoever has been silent longest is dropped whole, and the page and the answers say so; one that comes back is kept again and shown as lacking its older actions. Only what the ingest listener reports of an agent gets in, so nothing a visitor sends can push any of it out. `GET /api/agents` lists up to 200 sessions, also those that have gone, and `GET /api/agents/{id}` gives one agent's files and its last 2,000 actions on them. The page's list, the path on the map and the answer to "what did claude do" come from this one record. It holds paths, times and whether a file was read or changed; it has no text, no commands and nothing of people. An action on a file that was not on the map is counted and not named, so the first write of a new file has no name. A file is named only while its path is on the map (I16): one that was deleted since is counted, a renamed one counts as a file that is gone, since nothing says for certain that the new path is the same file, and an agent that worked on it before and after has two. In a replay the page names no more than the map of the present holds, and beside an agent, in the list and on the map, it names the file it is at only while that is there. What a page saw live it remembers until it is reloaded, and what everybody is sent of an agent that is here (its last 12 events and its last deed), may name such a file, as before there was a history. A failed edit is reported like any other and counts as a change; the chosen row says so. Of a long history the map joins and numbers only the files round the place the list is at (`workWindow` in `client/src/work.ts`). `timeline.jsonl` is still written and never served.

The timeline that "rewind" reads has two parts of 100,000 entries each, one for agents' events and changes of the graph and one for what people do, so that neither takes the other's room.

People are called whatever they choose (ADR-0004). The kind, agent or person, is the server's word and is shown beside every name. A browser's random token, sent in its first message, makes its windows, reloads and voice one actor; it is not a sign-in. People whose names read alike are told apart by a number the server adds. `you` tells a browser who it is, and `people` tells everyone who is connected, at most every 300 ms while that changes. Whoever closes their last connection leaves the map at once. An address may open 60 sockets at once and then 10 a second; behind a proxy, name it with `--trust-proxy`, or everybody shares that limit. Actor ids go up and are never used again in a run; `boot` in `hello` is random for each run, and the page drops its past when it changes. The server decides whom a name in a question means, and lists them when it is more than one.

## Invariants

`isolation.rs` below is `crates/codescape-server/tests/isolation.rs`. The cargo-metadata checks run with `--locked`, in the default and the `--all-features` (`cuda`) resolution.

| # | Invariant | Enforced by | State |
|---|---|---|---|
| I1 | No forbidden crate in the resolved build graph, default and `cuda` features: no ontology, memory-cloud, vault, Oxigraph, Postgres, RuVector, Solid or VisionClaw server crate | `isolation.rs` ban list `:16-37`, `build_graph_contains_no_knowledge_work_crates` `:106`, `cuda_feature_graph_contains_no_knowledge_work_crates` `:121`; negative control `the_check_itself_catches_an_injected_dependency` `:161` over the in-repo fixture `crates/codescape-server/tests/fixtures/forbidden/visionclaw-ontology` (workspace-excluded, always present) | enforced; gap: scans package names only |
| I1a | The only `visionclaw-*` crate in any feature set is `visionclaw-wire` | `isolation.rs` `visionclaw_wire_is_the_only_visionclaw_crate` `:139` (prefix ban, one exception, both feature sets); the cuda case asserts `visionclaw-gpu` is absent `:121`; the negative control also exercises the prefix filter `:161` | **enforced** |
| I2 | Records are byte-identical to the frozen fixtures: 52 B, `cluster@36`, `anomaly@40`, `community@44`, `centrality@48`, V5 = 1+8+52n | `crates/codescape-model/src/wire.rs` `record_matches_frozen_fixture_bytes` `:138` against `visionclaw-wire`'s fixtures; client side `client/src/__tests__/protocol.test.ts:137-177` decodes `client/src/__tests__/fixtures/v5_frame.bin`, which `crates/codescape-server/tests/wire_fixture.rs` pins to `visionclaw_wire::v5_frame` | enforced |
| I3 | Actors carry `AGENT_FLAG`; code records carry none | `codescape-model/src/wire.rs` `actors_carry_the_agent_flag` `:170`; the committed fixture carries one actor (`protocol.test.ts:146`) | enforced at helper level (a second encoding path could bypass) |
| I4 | `0x34` ack bytes equal the shared fixture | `codescape-model/src/wire.rs` `ack_round_trips_and_matches_fixture_shape` `:207` against `visionclaw_wire::broadcast_ack_frame`; client `protocol.test.ts:179` asserts the 21-byte layout | enforced in Rust; the client ack test checks layout, not a committed byte fixture |
| I5 | Ids are monotonic and stable, survive byte and serde round trips, exhaustion errors instead of wrapping, a hostile count is refused before allocation | `crates/codescape-model/src/ids.rs` tests `:221,237,249,283,296,313` | enforced |
| I6 | Codescape keeps its own `Cargo.lock` and is never a member of another workspace | root `Cargo.toml` `[workspace]`, committed `Cargo.lock`; every gate runs `--locked` | structural (separate repository) |
| I7 | PTX is refused unless `c_params` is 212 B, the launched kernels' arities match (`force_pass_kernel` 30, `cluster_cohesion_kernel` 13, `integrate_pass_kernel` 24) and `ptx-build-manifest.txt` says `provenance=compiled` with a content tag matching the file | `crates/codescape-layout/src/abi.rs:34,40,103,187`; `crates/codescape-layout/src/ptx_source.rs:107` binds the file to the manifest's `rewritten` tag; `content_tag` (FNV-1a 64) `:142`, pinned by `content_tag_matches_fnv1a_64_vectors` `:180`. ABI-parse fixtures `crates/codescape-layout/tests/fixtures/*.ptx` (the only committed PTX; never loaded at runtime) | enforced; gap: a hand-written manifest passes |
| I8 | `RUVECTOR_PG_CONNINFO` set means the server exits 2 at boot | `crates/codescape-server/src/config.rs:15,311`; `isolation.rs` `server_refuses_to_boot_with_a_ruvector_connection_string` `:272` spawns the binary | enforced |
| I9 | `client/**` reaches no file outside `client/` and only allowlisted packages | `client/src/__tests__/isolation.test.ts:19` (allowlist), `:71` (walk), `:111`, `:118` | enforced, no exceptions (the VisionClaw `binaryProtocol.ts` exception was replaced by the committed byte fixture at import) |
| I10 | No dependency on the VisionClaw repository: no `git+` source naming VisionClaw (or its former name AR-AI-Knowledge-Graph), and no path package outside this repository | `isolation.rs` `no_dependency_comes_from_the_visionclaw_repository` `:215` (both feature sets; exactly the six members are path packages); matcher control `the_visionclaw_repo_matcher_catches_known_urls` `:254` | **enforced** |
| I11 | A permissively licensed crate ships with no AGPL or GPL-3.0 crate (normal and build dependencies, transitively) | `isolation.rs` `no_permissive_crate_depends_on_an_agpl_crate` `:324` (both feature sets; at least two permissive members checked) | **enforced** |
| I12 | An actor is of the `agent` kind only if the ingest listener reported it: no name and no field a network client sends makes it one, and wherever the page or an answer shows a name it shows the server's kind beside it | `crates/codescape-server/src/routes/ws.rs` `introduce`; `crates/codescape-server/src/ingest_sink.rs`; `crates/codescape-server/tests/live_agents.rs` `a_network_client_cannot_pass_itself_off_as_an_agent`, `every_door_makes_the_same_of_a_name`, `an_answer_says_who_is_an_agent_whatever_they_are_called`; `client/src/ui/Who.tsx`, `client/src/__tests__/presence.test.tsx` | enforced. Names do not carry this: a plain agent's name is refused to people as a courtesy, and any other may suggest one. The XR room protocol has no field for the kind; only people join it |
| I13 | The agent hook sends only a label, an action kind and the paths of existing files inside mapped repositories, never ignored or secret-looking ones | `crates/codescape-hook/tests/sender.rs` | enforced |
| I14 | By default no route or socket names a configuration file that is not on the build-manifest list, including from a data directory that listed it before | `crates/codescape-server/tests/live_agents.rs` `configuration_names_leave_by_no_route_even_from_an_older_data_directory`; `crates/codescape-ingest/src/tests.rs` `configuration_files_are_counted_but_not_named`, `a_reference_to_a_withheld_file_is_known_however_it_is_written`, `a_label_that_mentions_a_withheld_file_is_not_shown` | enforced for names and paths of files; gap: source text and shared agent text are not filtered, nor a comment naming a file that is absent or in an ignored folder |
| I15 | A person's name is display text and identifies nobody. It passes `names::clean` on every socket (NFC; letters, numbers and marks of any script, spaces and name punctuation; nothing invisible or direction-changing but joiners between letters that need them; at most 40 characters). Who is the same person is decided by the browser's random token, which is sent to nobody else, logged nowhere and permits nothing; people whose names read alike stay separate actors with a number of the server's. An actor id is given to one actor only in a run of the server, and `boot` in `hello` tells one run from another | `crates/codescape-server/src/names.rs`; `crates/codescape-server/src/people.rs`; `crates/codescape-server/tests/live_agents.rs` `every_door_makes_the_same_of_a_name`, `two_anns_are_two_people_and_a_squatter_costs_ann_a_number_at_most`, `a_browsers_token_is_told_to_nobody_and_written_nowhere`, `nobody_gets_the_id_of_somebody_who_was_here_before`; `client/src/__tests__/presence.test.tsx` | enforced on the events, voice and XR sockets; an XR member appears on the desktop as its claimed public key, shortened in the page; the token is no sign-in and proves only the same browser, and over plain HTTP it can be read and replayed |
| I16 | What agents did and do (`GET /api/agents`, `GET /api/agents/{id}` and the answers to "what did X do" and "what is X doing") names only files whose path is on the map at the moment of the answer. The server decides it; every other file is a count and `null` in an action, with no path, folder, hash, node id or place in the list. What is kept of agents is filled by the ingest listener alone | `crates/codescape-server/src/work.rs` `a_file_that_is_not_on_the_map_now_is_counted_and_in_no_way_named`; `crates/codescape-server/tests/live_agents.rs` `a_late_visitor_reads_no_name_that_has_left_the_map`; `crates/codescape-server/src/queries.rs` `nothing_a_visitor_sends_pushes_out_what_agents_did`; `client/src/__tests__/work.test.tsx` `names no file that has left the map, at no moment, and joins none over it` | enforced for these doors; the roster and the live events of an agent that is here are not covered: they name its last 12 events and last deed |

Not invariants yet (recorded so nobody cites them as enforced):

- **GPU conforms to the CPU oracle** (files k-NN overlap at least 0.9; symbols at least the CPU self-baseline minus 0.1). The `#[ignore]` test `gpu_conforms_to_cpu_oracle` is a required P2 gate step with committed output, not an invariant.
- **Egress allowlist and no corpus mount.** `codescape-server/src/egress.rs` holds the allowlist, but no test proves the process cannot reach anything else, and compose non-publication is not an egress boundary. Open until an egress test exists.

## Deployment topology

```mermaid
flowchart LR
  B[Browser on LAN] -->|:3001 /codescape/| N[VisionClaw dev nginx]
  N -->|codescape:4100, prefix stripped,<br/>X-Forwarded-*| S[codescape service :4100]
  L[Host loopback :4100] --> S
  XR[Godot XR client] -->|/wss| S
  H[codescape-hook<br/>in Claude Code] -->|bearer, :4101,<br/>never published| I[codescape service :4101]
  S --> ASR[nemotron-asr]
  S --> TTS[pocket-tts]
  S -.-> LOOM[Loom door]
```

- One process, two listeners: `:4100` for clients, `:4101` for hook ingest. `:4101` is never published.
- In VisionClaw, Codescape is its own compose service, built by `deploy/codescape-entrypoint.sh` from the `codescape/` submodule mounted read-only, with source directories mounted read-only, its own cargo caches, `cap_drop: ALL` plus `DAC_READ_SEARCH` (to read the compose secret), and `:4100` published on host loopback only. The dev nginx reaches it as a network peer. The full contract is [`../deploy/README.md`](../deploy/README.md).
- Standalone, it is one binary with `--bind 127.0.0.1`.

## Open items

- **Performance targets** (100k nodes): GPU step 5 ms, measured 7.8 ms (kernels 1.7 ms); cold settle 10 s, measured 13.7 s on GPU and 56.6 s on CPU. Cause identified as host-side work per step. Numbers were reported by workers, not re-run; re-run here after import.
- **Presence shim gaps** (P4): `/ws/presence` speaks the XR handshake but carries no avatars between clients; the XR agent hover label is empty.
- **XR writes** (P4): `/wss` ignores `nodePin`, `nodeUnpin` and `nodeDrag`, and there is no physics write, so the XR client greys those controls (VisionClaw ADR-2143 A6). Whether Codescape should honour drag and pin is undecided.
- **XR actor labels**: XR actors show the 64-character pubkey; they should carry a short display label, as the desktop halo label does.
- **Initial camera framing**: closed for the map, which fits the free part of the window (ADR-0003). In the graph view an untouched overview follows the layout as it spreads.
- **P6 Publish and dispatch**: TLS and NIP-98 on every route, pubkey allowlist, published `:4100`, the kind-31402 relay to `/v1/voice-intent`. Until then auth is open and `:4100` stays on loopback (dev nginx waiver aside). There is no other mode to choose: `build_verifier` returns `OpenAccess` and `--require-auth` refuses to start (`crates/codescape-server/src/auth.rs:136-143`), and `/ws/presence` reads a claimed DID without checking its signature (`routes/presence.rs:89-91`), so a name in an XR room is unproven. Whoever can reach the port can do all it offers (ADR-0001, note of 2026-12-28).
- **Typed-decision endpoint is not held to local**: an explicit `CODESCAPE_JEV_ENDPOINT` is returned before the local-only test and joins the egress allowlist, so `CODESCAPE_JEV_ALLOW_CLOUD=0` does not refuse a non-local one (`crates/codescape-server/src/voice/jev.rs:190-200`, `src/config.rs:288`). The module documentation says the opposite. Open; the endpoint in the deployment contract is local (ADR-0001, note of 2026-12-28).
- **Audit gaps** (ADR-2143 A2.5): bearer scheme match is case-sensitive beyond `Bearer`/`bearer`; the rate limiter is one shared bucket with no constructor validation.
- **Import couplings**: closed at import (ADR-0001). `visionclaw-wire` 0.1.0 comes from crates.io, the PTX from `CODESCAPE_PTX_DIR`, the I1 negative control is an in-repo fixture, the client's wire cross-check is a committed byte fixture, and I1a, I10 and I11 are tested.

## Change process

A change that alters an invariant, the crate DAG, the wire mapping or the deployment contract needs an ADR in `adr/` and an edit here in the same commit. Review triggers: a graphicle rev bump; any change to the V3 record, V5 envelope or `0x23`; a new egress target or published port; a new crate; a licence change.
