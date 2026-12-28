---
id: ADR-0001
title: Codescape is extracted from VisionClaw into its own repository with a per-crate licence split
date: 2026-10-18
decision_status: accepted
implementation_status: complete
activation_status: live
supersedes: []
superseded_by: []
verified_commit: the import commit ("feat: import Codescape from VisionClaw cac36a028 (ADR-0001)"), parent 77a1748
verified_paths: [Cargo.toml, Cargo.lock, crates/codescape-server/tests/isolation.rs, crates/codescape-server/tests/wire_fixture.rs, client/package.json, client/src/__tests__/fixtures/v5_frame.bin, deploy/codescape-entrypoint.sh, docs/evidence/import-gate.txt]
owner: jjohare
review_trigger: the code import landing; visionclaw-wire's first publication; a proposal to depend on any VisionClaw crate other than visionclaw-wire; a licence change to any crate
repo: codescape
---

# ADR-0001: Codescape is extracted from VisionClaw into its own repository with a per-crate licence split

## Scoped external-review note, 2026-12-28

An external review of the estate, passed on by the owner, made four statements
about this product. They were read against the source at
`9c4881087cc5d1cedc519ce9b43c02235f9fce94` (`main`). Nothing was built, run or
deployed for this note, and nothing is changed by it but documents. The review
cites its points under identifiers of another repository's form (`VC-nn.n`);
none of them names anything in this repository.

| Statement | Verdict | Evidence at the commit read |
|---|---|---|
| The server runs with access open | confirmed, and there is no other mode | `crates/codescape-server/src/auth.rs:120-143` |
| `/ws/presence` does not check the signature, and a claimed DID is a label | confirmed | `crates/codescape-server/src/routes/presence.rs:89-91`, `:126`; `src/xr_presence.rs:20-21`, `:182-184` |
| An explicit `CODESCAPE_JEV_ENDPOINT` is used before the local-only check | confirmed | `crates/codescape-server/src/voice/jev.rs:187-202` |
| VisionClaw pins this repository at `e3b76f6`, without the presence repair | stale | below |

**Access.** `build_verifier` returns `OpenAccess` or, with `--require-auth`, an error, and
`--require-auth` is a refusal to start, not a switch (`auth.rs:136-143`). So
there is no configuration of this server in which a client is asked who it is.
What a client that can reach `:4100` may do is everything the port offers
(`routes/mod.rs:558-573`): read the map of every mounted repository; read which
agents worked and which files on the map they read and changed (within I16);
search and query; and open the events, positions, voice and presence sockets.
Voice spends the recogniser, the speech service and the question path. This is
the posture BASELINE and the README already state, said in full: the only
control is who can reach the port. Under VisionClaw it is published on host
loopback unless the operator sets `CODESCAPE_PUBLISH_ADDR` or `VISIONCLAW_BIND`
(VisionClaw `80f8448`, `docker-compose.unified.yml:232`, `:649`), and only the
dev nginx carries `/codescape/`. Severity: high on a port published to a
network of people who should not see the estate's file tree and agent activity;
none on loopback. Closing it is P6 and needs the owner's decision on who is let
in.

**Presence.** The handshake issues a challenge and reads the answer's DID and
room, and discards its signature (`routes/presence.rs:90`). Who a room member
says they are is therefore unproven, to the other members and to desktops, which
list the claimed key. Presence identity is not something to rely on wherever
the port is reachable by anyone but its operator. The same P6 verifier closes
it, with one addition: the socket must check the signature over its own
challenge.

**The typed-decision endpoint.** `resolve` returns an explicit
`CODESCAPE_JEV_ENDPOINT` at `voice/jev.rs:190-199`, before the test at `:200`
that refuses when nothing has declared the endpoint local. The module's own
documentation says a non-local endpoint needs `CODESCAPE_JEV_ALLOW_CLOUD=1`
(`:11-12`, `:169-170`); for an explicit endpoint that is not so, and no test of
the host is made. The resolved URL is then added to the egress allowlist
(`src/config.rs:288`), so the allowlist does not refuse it either. What goes to
that endpoint is the utterance (`jev.rs:236-255`). The value in the deployment
contract (`deploy/README.md`) is a local one. Severity: medium, and only by an operator's own setting of a non-local
URL. A fix that fits: test the host of an explicit endpoint as the Loom does,
ahead of the return, with a test for each case; about thirty lines and no
decision.

**The pin.** Stale. VisionClaw pinned `e3b76f6` from 30 October (VisionClaw
`2c8e39d83`) to 24 December, when `fcded15e1` pinned `631d2aa`, which contains
the presence repair `d2c3c3b`; since `45593c02e` (28 December) it pins
`9c48810`, this repository's `main`. The fifteen commits from `e3b76f6` to
`a9c407a` do hold what the review says they hold: the repair recorded in the
next section, a gate on the client's `?server=` override, and a bound on the
spoken answer.

Proposed fixes above are suggestions. No decision is taken by this note.

## Presence repair, 2026-11-03

Implementation `d2c3c3b4e65b39788b3489b52badbc92488b2f6b` fences relay calls to
currently registered membership ids. Pose frames retain a lossy bounded queue;
roster transitions have an independent bounded control queue. Saturating the
control queue explicitly closes the peer so reconnect must obtain a fresh
roster. It cannot silently retain an inconsistent roster. The XR topology JSON
also carries the snapshot repository label and monotonic revision with each
node, including annotated nodes. This revision is not a Git commit identifier.

The full workspace run with serial tests passes 299 tests including doctests,
with 7 ignored; warnings-denied Clippy across all workspace targets and rustdoc
pass. An initial concurrent ingest file-watcher timing failure passed both its
isolated rerun and the full serial rerun without assertion changes. Presence
regressions cover stale replacement handles, pose-queue saturation and explicit
closure on control-queue saturation. No service was deployed.

## Scoped external-review note, 2026-11-02

Source reading at `58108c0357bd0dbf6588f8b6adf6e044f4c04556` confirms two
presence gaps within this product. `PresenceHub` replacement removes the old
member, but an already-held `Membership` can still call `relay`; the method at
`crates/codescape-server/src/xr_presence.rs:668-677` does not check that its
local_id remains a current room member. `Inner::send_all` at `:521-524` uses
`try_send` for roster transitions and pose frames on the same bounded queue
created at `:603`, so saturation can lose join/leave information as well as
poses. Neither observation invalidates the extraction/build isolation decision.
Closure needs a replacement-handle test and a saturated-queue test proving
membership transitions are delivered or recovered. No runtime test or
deployment was performed for this note.

**Status: Accepted, import landed.** Imported from VisionClaw [`cac36a028`](https://github.com/DreamLab-AI/VisionClaw/commit/cac36a028) (on `main`; source range `b63068e3d^..cac36a028`, developed on `feat/codescape`) in the commit "feat: import Codescape from VisionClaw cac36a028 (ADR-0001)" on top of the skeleton `77a1748`. Activation (VisionClaw consuming this repository as its `codescape/` submodule) is VisionClaw's change and has not happened.

## Context
- Codescape was built inside VisionClaw under [ADR-2143](https://github.com/DreamLab-AI/VisionClaw/blob/main/docs/adr/ADR-2143-codescape-section-separate-workspace-and-port.md) (amendments A1 to A4), on branch `feat/codescape` from `b63068e3d`. It already had its own Cargo workspace, lock, port and a tested isolation boundary from the knowledge-work system.
- Two couplings tied it to VisionClaw's tree: `codescape-model/src/wire.rs:18-19` includes VisionClaw's `visionclaw-protocol/src/wire_fixtures.rs` by `#[path]`, and `codescape-layout`'s `cuda` feature depends on `visionclaw-gpu` by path for build-compiled PTX.
- In VisionClaw every Codescape crate was `AGPL-3.0-only` (workspace default). The I/O-free crates `codescape-model` and `codescape-collab` contain nothing estate-specific and are useful on their own.
- VisionClaw's repository is about 72 GB with its history; Codescape's code is a small fraction of it.

## Decision
1. **Own repository.** Codescape lives in `DreamLab-AI/codescape` with a fresh history. The import commit cites the VisionClaw range it came from: `b63068e3d^..cac36a028`, now on VisionClaw `main` (ADR-2143 A5 recorded `..098d3ff98`; `cac36a028` is its descendant and carries the A5 decoupling and the licence split). Paths map `crates/codescape/<crate>/` to `crates/<crate>/` and `client/src/codescape/` to `client/`.
2. **Licence split.** The copyright holder relicenses at extraction:
   - `codescape-model`, `codescape-collab`: `MIT OR Apache-2.0`, publishable to crates.io.
   - `codescape-ingest`, `codescape-layout`, `codescape-server`, `client/`, and everything else: `AGPL-3.0-only`.
   - Nothing permissively licensed may depend on anything AGPL (BASELINE I11).
3. **Wire coupling.** VisionClaw publishes a new crate, `visionclaw-wire` (`MIT OR Apache-2.0`, 0.1.0 on crates.io since 2026-10-18), holding the frozen 52-byte V3 record, the V5 envelope, `0x23`, `0x34` and their fixtures. `codescape-model` depends on it from crates.io instead of a `#[path]` include. It is the only `visionclaw-*` crate Codescape may depend on (BASELINE I1a). No crate takes a git dependency on the VisionClaw repository (BASELINE I10).
4. **GPU coupling.** `codescape-layout` no longer links `visionclaw-gpu`. The CUDA engine loads the unified PTX and its `ptx-build-manifest.txt` at runtime from `CODESCAPE_PTX_DIR` and applies the existing checks unchanged: `c_params` 212 bytes, the launched kernels' arities, `provenance=compiled` and a matching content tag (BASELINE I7). The content-tag function (FNV-1a 64) is copied byte-exactly from `visionclaw-gpu` and pinned by test vectors, and the directory must hold the PTX exactly as the build wrote it (after its rewrite), since the tag is checked against the manifest's `rewritten` field. Without a valid PTX it falls back to the CPU engine and says why in `/api/health`.
5. **graphicle** stays a pinned git dependency at rev `003f93605d895ed69f0cf06690dd296474385b99`.
6. **Deployment stays in VisionClaw.** VisionClaw mounts this repository as a git submodule at `codescape/` and keeps the `codescape` compose service and the dev nginx `/codescape/` location. This repository documents that contract in `deploy/README.md` and ships no compose file of its own.

## Invariants
- ADR-2143's invariants I1 to I9 carry over unchanged in substance, re-homed in `docs/BASELINE-codescape.md`.
- I1a (new): `visionclaw-wire` is the only `visionclaw-*` dependency allowed, in every feature set. Today's isolation test bans named crates and its cuda case asserts that `visionclaw-gpu` is present, so the check (a prefix ban with one exception, cuda assertion inverted) is added at import. Dropping `visionclaw-gpu` closes ADR-2143's "cuda graph covered from P2" caveat.
- I10 (from ADR-2143 A5, same number): no git dependency on the VisionClaw repository. Not enforced until import.
- I11 (new): no permissive crate depends on an AGPL crate. Not enforced until the import adds a licence check over `cargo metadata`.

## Consequences
- **Gained.** Codescape builds, tests and releases without a VisionClaw checkout. The two permissive crates can be published. The GPU path no longer needs nvcc at Codescape build time, and a PTX swap no longer needs a rebuild.
- **Costs.** VisionClaw must publish and version `visionclaw-wire`, and a V3 change becomes a two-repository change (publish, then bump here). The PTX now crosses a runtime boundary, so provenance rests on the manifest check, whose known gap (a hand-written manifest passes) matters more than before. A submodule pointer must be bumped in VisionClaw for each deployed change.
- **Follow-on work at import** (done in the import commit unless stated).
  - The I1 negative control now depends on an in-repo fixture package named `visionclaw-ontology` (`crates/codescape-server/tests/fixtures/forbidden/`, excluded from the workspace) instead of VisionClaw's crate by sibling path.
  - The client's wire cross-check against VisionClaw's `client/src/types/binaryProtocol.ts` is replaced by a committed byte fixture, `client/src/__tests__/fixtures/v5_frame.bin`, written by `visionclaw_wire::v5_frame` and pinned to it by `crates/codescape-server/tests/wire_fixture.rs` (in the AGPL server crate, so the published `codescape-model` ships no test that reads outside its package). The isolation test has no exception left.
  - I1a and I11 were already tested at `cac36a028`; I10 is added.
  - Done 2026-10-31: the P0/P1/P2 phase gates re-run here, output under `docs/evidence/<phase>/` (see Close-out 2026-10-31).
- **Forbidden.** A dependency on any VisionClaw crate other than `visionclaw-wire`; a path or git dependency on the VisionClaw repository; compiled-in PTX.

## Alternatives rejected
- **Stay in VisionClaw.** Codescape's releases would remain tied to a 72 GB repository and its CI, the permissive crates could not be published cleanly from an AGPL tree with estate-specific neighbours, and isolation from the knowledge-work system would keep depending on reviewers noticing cross-tree edits.
- **`git subtree split` to carry history.** The Codescape tree was committed late (ADR-2143 A2.6 cites working-tree lines because the tree was untracked), so a split would carry little real history while dragging VisionClaw paths and commit messages about unrelated work. A fresh import that cites the source range keeps the provenance without the noise.
- **Git dependency on VisionClaw for the wire fixtures and the GPU crate.** Cargo would fetch the 72 GB repository for every cold build, the dependency would pull VisionClaw's workspace resolution into Codescape's lock, and `visionclaw-gpu` brings `visionclaw-domain` with it, which is exactly the knowledge-side surface I1 exists to keep out.

## Verification
- Skeleton: `77a1748`. Import: the commit named above; gate output, raw, in [`../evidence/import-gate.txt`](../evidence/import-gate.txt).
- `cargo test --workspace --locked`, with and without `--features codescape-server/cuda`, passes, including the isolation suite: I1 with an in-repo negative control, I1a `visionclaw_wire_is_the_only_visionclaw_crate`, I10 `no_dependency_comes_from_the_visionclaw_repository` (shown to fail when `visionclaw-wire` is pointed back at a VisionClaw path), I11 `no_permissive_crate_depends_on_an_agpl_crate`.
- `cargo tree -p codescape-model` and `-p codescape-collab` show no graphicle (in the evidence file).
- `cargo publish --dry-run -p codescape-model -p codescape-collab` packages and verifies both crates against `visionclaw-wire` from crates.io.
- The client builds and tests with its own `package.json`, and its isolation test has no exception left.
- Follow-on, not done here: re-run and commit the P0/P1/P2 phase evidence under `docs/evidence/<phase>/`; VisionClaw's switch to the submodule.

## Close-out 2026-10-30

Activation `inactive` → `live`. The activation event named in the status line (VisionClaw consuming this repository as its `codescape/` submodule) has happened and is serving:

- VisionClaw `main` at `772039bd1` declares `[submodule "codescape"] url = https://github.com/DreamLab-AI/codescape` in `.gitmodules` and pins gitlink `e3b76f63e` (`git ls-tree dreamlab-github/main codescape`), which is this repository's `origin/main`. The host checkout's submodule tree is at the same commit (`git -C project/codescape rev-parse --short HEAD` → `e3b76f6`).
- `docker-compose.unified.yml:463` defines the `codescape` service with `entrypoint: ["/app/codescape/deploy/codescape-entrypoint.sh"]` and `CODESCAPE_PTX_DIR: /codescape-target/ptx` (Decision 4's runtime PTX load).
- The container `codescape` (compose project `ar-ai-knowledge-graph`) is `Up (healthy)` with `/app/codescape` bind-mounted read-only from the submodule. `GET http://127.0.0.1:4100/api/health` inside it returned `"engine":"cuda"`, `"engine_reason":"cuda: NVIDIA RTX A6000 (visionclaw_unified PTX isa 9.0 tag 7b41d3561a264b78, provenance compiled)"`, `"nodes":94249`, `"settled":true`, `"version":"0.1.0"`.

Still open, not a blocker for activation: the P0/P1/P2 phase gates have not been re-run here. `docs/evidence/` at `e3b76f6` holds only `README.md` and `import-gate.txt`.

## Close-out 2026-10-31

The follow-on is done: the phase gates were re-run in this repository and the raw output is committed under `docs/evidence/P0/`, `P1/` and `P2/` (index and result table in [`../evidence/README.md`](../evidence/README.md)). Source `0256a85`, then `865bb26`; `CARGO_TARGET_DIR` outside any worktree.

- **P0:** `cargo test --locked -p codescape-model` 22 + 2 passed; `-p codescape-server --test isolation` 8 passed (negative control, I1a, I10, I11); `cargo tree` shows no graphicle under `codescape-model` or `codescape-collab`.
- **P1:** `cargo fmt --all --check` **failed** at `0256a85` (`crates/codescape-server/src/voice/jev.rs`). The failure stays in `P1/gate-rust.txt`; `865bb26` is the formatting-only fix and the re-run is exit=0. Clippy `-D warnings`, `cargo test --workspace --locked` (0 failed, 6 ignored CUDA device tests) and `cargo doc` with `-Dwarnings` all exit=0. Client: vitest 86 passed, `vite build` exit=0.
- **P2:** `CODESCAPE_GPU_TESTS=1 cargo test -p codescape-layout --features cuda -- --ignored gpu_conforms_to_cpu_oracle` passed on an RTX 6000 Ada: symbols 0.868, files 1.000. PTX refusal tests (15) and egress unit tests (4) pass.

The commands are cargo and vitest as listed above, so the evidence is reproducible from the headers in each file. Not covered, and not claimed: the host `docker inspect` check, a network-level egress test, edit-to-visible latency and the 100k step/settle targets (ADR-2143 A1.4 still lists the last two as missed).
