---
id: ADR-0003
title: The desktop opens on a map of folders, and files that are not the repository's own are told apart
date: 2026-12-23
decision_status: proposed
implementation_status: complete
activation_status: inactive
supersedes: []
superseded_by: []
verified_commit:
owner: jjohare
review_trigger: a graphicle rev bump (link resolution, dispatch table); a new tree-sitter grammar; a request to stream map positions to XR
repo: codescape
---

# ADR-0003: The desktop opens on a map of folders, and files that are not the repository's own are told apart

## Context
On the owner's nine repositories the opening view was three dots in empty space,
the repository list held package names such as `axios`, communities were led by
minified libraries, the Godot client was missing, and every link between
repositories was a guess: graphicle matches bare names over the whole corpus.
The canvas was redrawn sixty times a second with nothing moving.

## Decision
- The desktop's default view is a **map**: folders are discs in discs, a file is a
  dot whose area is its length, symbols open inside a file as it grows on screen.
  It is computed in the browser from paths and sizes, so it is the same each
  visit. The force layout stays as the **graph** view (`?view=graph`). The wire,
  the layout engine and what XR receives do not change.
- **Whose file it is** is decided at ingest (`origin.rs`), first match wins:
  `.gitattributes` (`linguist-vendored`, `linguist-generated`, also negated);
  path (`vendor`, `third_party`, `node_modules`, `generated`, `*.min.js`,
  `*_pb2.py` and the like, and `addons` in a Godot project); text (JavaScript or
  CSS averaging over 400 bytes a line, embedded data aside, is minified; a
  generator's notice in the first 12 lines).
  Such files stay mapped, searchable and linked. They are grey, belong to
  community 0 and have no importance.
- **Files graphicle has no parser for** are nodes when their kind is listed
  (`plain.rs`) and their name does not look like a secret. GDScript is parsed with
  `tree-sitter-gdscript` 6.1.0 (MIT). Everything else stays out and is counted.
- **Configuration files are listed only on request** (amendment, 2026-12-24;
  `CODESCAPE_SHOW_CONFIG_FILES`, default off). Viewing needs no sign-in and a
  name alone can disclose something. They are recognised by extension, build
  manifests excepted by an exact list of names (`plain.rs`), and kept out of the
  path filter, so no route or socket sees them. What refers to one (an import, a
  `source`, a tsconfig `extends`, a comment, heading or manifest key that spells
  its name) is removed (`withheld.rs`). A reference is judged by how its source
  line writes it: a path to configuration goes, whether or not the file is on
  this disk; a package that a manifest declares or code imports by name stays,
  though a withheld file has the same name. The names on disk are read with the
  tree and then follow file events, so an edit walks nothing. The files
  are counted (`coverage.configuration`, additive); while they are withheld the
  unmapped summary names only well-known extensions. Configuration whose name
  looks like it holds keys, `.tfvars` among them, is never listed. Manifests are
  still read from disk for dependency links.
- **A link needs to be possible.** Between repositories, and between Rust crates,
  a manifest must declare the dependency; between languages, one must be able
  to name the other; nothing links into another crate's tests. A shell script
  that runs a program by its path is linked to it regardless.
- `GET /api/graph/estate` (additive) gives repositories, the dependencies between
  them with package names, and file origins. No file text. A client without it,
  or a server without it, still works.
- The desktop **draws on demand** and asks for a low-latency canvas
  (`desynchronized`; `?sync=1` turns that off).

## Consequences
Upgrading re-reads the repositories once; ids are append-only and the epoch does
not change, so saved positions, links and timelines stay valid, and new files get
new ids. The previous version still starts on an upgraded data directory: it
reads the repositories again, keeps ids, epoch and timeline, and forgets the
saved places of the files it does not map. A Python or Go dependency between repositories is not read from its
manifest, so it is not drawn. A dependency used without being declared is not
drawn either, which includes a relative import or include that reaches into
another repository. A folder called `vendor` or `generated` that holds the
repository's own work needs a `-linguist-vendored` line in `.gitattributes`. The map does not show closeness by use; the graph view does.

Configuration: the first start with the setting off re-reads the repositories and
serves none of the withheld names; `timeline.jsonl` is written but never read
back, and it, `ids.bin` and the parse cache keep old names on disk. Ids are
unchanged, so the setting can be turned on again. A reference is matched by
its source line; where that cannot be read, by name, and then an undeclared
package called like a withheld file is lost. References dropped for a file that
has since gone return at the next rebuild. A comment is known only by the names
of files on disk outside ignored and hidden folders. Source text, and agent text
where shared, can still mention a file.

## Verification
`cargo test --workspace --locked` (`codescape-ingest` `tests.rs`, `origin.rs`,
`packages.rs`, `godot.rs`; `codescape-server/tests/live_agents.rs`
`the_estate_says_what_is_generated_and_shows_no_text`) and `cd client && npm test`
(`estateMap.test.ts`, `mapScene.test.tsx`, `redraw.test.tsx`,
`demandFrames.test.tsx`). Run on a full-size estate of nine
repositories. Not deployed, so activation is inactive.
