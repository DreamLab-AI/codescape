# Changelog

All notable changes to this repository are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); crates follow semantic versioning once published.

## [Unreleased]

### Added
- `@ontology <iri>` code annotations (VisionClaw ADR-2164 D1-D3): `codescape-ingest::annotations` parses whole-line comment annotations (one to eight `urn:ngm:class:` or `urn:visionflow:page:` IRIs, shape-checked only), binds each to the symbol its comment block documents (attribute and decorator lines allowed between), else to the innermost containing symbol, else to the file, and rolls them up to the file node. The server keeps the table inside each publication, re-reads the delta's changed paths (a comment edit arrives as a delta: verified live, the refs updated within 2 s and bound to the documented method), defensively re-reads a batch's paths when it yields no delta, and rebinds on every publish. The XR `initialGraphLoad` adds `metadata.ontology_refs` (`<iri>#L<line>` sorted by IRI then line, at most 32, omitted when empty) on annotated nodes, and `GET /api/graph/ontology-refs?repo=` lists `[{key, id, path, line, iri}]`. No new dependency; `Cargo.lock` unchanged.
- Repository skeleton: README, AGENTS.md and CLAUDE.md, the governing document `docs/BASELINE-codescape.md`, the ADR ledger with ADR-0001 (extraction from VisionClaw and the licence split), the deployment contract, licence texts and a workspace stub.
- Import of the five crates, the desktop client and the deploy entrypoint from VisionClaw `cac36a028` (on `main`, source range `b63068e3d^..cac36a028`; ADR-0001). Paths map `crates/codescape/<crate>/` to `crates/<crate>/`, `client/src/codescape/` to `client/` and `scripts/codescape-entrypoint.sh` to `deploy/codescape-entrypoint.sh`.
- `codescape-model` depends on `visionclaw-wire` 0.1.0 from crates.io; the committed `Cargo.lock` carries its registry checksum.
- Isolation test I10, `no_dependency_comes_from_the_visionclaw_repository`: no `git+` source naming VisionClaw and no path package outside this repository, in both feature sets. I1a and I11 arrive tested.
- The I1 negative control uses an in-repo fixture package (`crates/codescape-server/tests/fixtures/forbidden/visionclaw-ontology`, excluded from the workspace), so it always runs.
- `client/src/__tests__/fixtures/v5_frame.bin`, written by `visionclaw_wire::v5_frame` and pinned by `crates/codescape-server/tests/wire_fixture.rs`; `protocol.test.ts` decodes every field of it. This replaces the cross-check against VisionClaw's `binaryProtocol.ts`, and the client isolation test has no exception left.
- `client/package.json` and `package-lock.json`: the client stands alone, with direct dependencies pinned to the exact versions VisionClaw's client resolved at import.
- CI: fmt, clippy, tests and rustdoc with and without the `cuda` feature (the CUDA job compiles and links in a CUDA devel container, no device), the publish dry-run of the permissive crates, and the client typecheck, tests and build.
- `docs/evidence/import-gate.txt`: raw output of the import gate.
- `coverage` in `GET /api/health` (`indexed`, `unsupported`, `by_extension`): files the graph leaves out because the engine has no extractor for them, counted when the repository is opened. Ignored files, prose, licences, images and recordings are not counted. The legend shows them, code first. There is still no GDScript extractor.
- The inspector lists callers, callees, imports and the containing node from `GET /api/graph/node/{id}`; every row selects and flies to its node, and `copy` takes `path:line`. The route adds `neighbours_total` and, past 200 links, cuts containment first.

### Changed
- `deploy/codescape-entrypoint.sh` builds from a read-only checkout at `${CODESCAPE_SRC:-/app/codescape}`, takes the GPU sources from `${CODESCAPE_GPU_SRC:-/app/crates/visionclaw-gpu}`, and builds the client from a writable copy whose `node_modules` falls back to `${CODESCAPE_NODE_MODULES:-/app/client/node_modules}`. Vite loads its config with `--configLoader runner` and caches under the copy, so nothing is written into a shared `node_modules`.
- The client's Vite cache moves from `node_modules/.vite` to `client/.vite` (override `CODESCAPE_VITE_CACHE`); the bundle is written to `target/codescape-dist` (override `CODESCAPE_DIST`).
- The `dogfood` ingest smoke test reads this repository's own `crates/`.
- `focus`, `explain`, `callers`, `callees`, `affected` and `path` select and fly to their answer whenever there is one, with the candidates as alternatives. A name that matches nothing exactly is said to be inexact ("No exact match for X; nearest is Y"), and `callers`, `callees` and `affected` then return no nodes until one is chosen. The same holds for spoken commands.
- A typed or spoken view command changes the page once, from the server's parsed command, instead of once on the page and again on the answer (`back` went two steps, `zoom in` never acted when spoken). The command box shows the words used, not JSON; the voice socket sends its final caption ahead of the answer for this. `reset view`, `home`, `resume` and `docs` join the shared grammar, and spoken `this` follows the page's selection.
- Communities are named after the directory most of their files share, or their two most central files; the number stays as the handle for commands. Hulls wrap open files at their own positions without the farthest tenth, and are not drawn at L0.

### Fixed
- A scene link (`?repo=`) passes its repository to every REST call as well as the sockets, and a page whose snapshot and streams name different repositories says so and applies nothing.
- The desktop client follows graph revisions: a lost delta reloads the snapshot once, duplicates are ignored, deltas that arrive during a load wait for it, and the snapshot is reloaded after every reconnect, because a restarted server can offer a different graph under the same epoch and revision. An analytics pass that changes nothing is now broadcast as an empty delta, as it takes a revision; `/ws/events` repeats `hello` after dropping events.
- The lag shown is the server's last report, for at most 3 s, or the frames waiting in the decoder. It used to keep its highest value. The server repeats a report each second while it lasts and sends one zero when it ends.
- Push-to-talk: releasing or pressing again while the microphone opens no longer leaves it recording, and a new press stops the spoken answer to the last one, on the page and on the server.
