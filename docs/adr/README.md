# Codescape decision records

See [`PREAMBLE.md`](PREAMBLE.md) for how to work against this pack. The governing document is [`../BASELINE-codescape.md`](../BASELINE-codescape.md).

## Routing

| Question | Go to |
|---|---|
| Why is Codescape its own repository, and how is it licensed? | ADR-0001 |
| What must never change (wire, ids, isolation, PTX checks)? | BASELINE §Invariants |
| How does VisionClaw deploy it? | [`../../deploy/README.md`](../../deploy/README.md) |
| How do agents reach the map, and what may they send? | ADR-0002, [`../AGENT-HOOK.md`](../AGENT-HOOK.md) |
| What does the map show, whose files are grey, and when are two files linked? | ADR-0003 |
| What may a person be called, and how does the page know who is here? | ADR-0004 |
| What may the history of an agent name, and what can push it out? | ADR-0005 |
| When does a layout stop? | ADR-0006 |
| Why a separate workspace, port and isolation boundary at all? | VisionClaw ADR-2143 (history) |

## Ledger

| ID | Title | Decision | Implementation | Activation | Date |
|---|---|---|---|---|---|
| [ADR-0001](ADR-0001-extraction-from-visionclaw.md) | Codescape is extracted from VisionClaw into its own repository with a per-crate licence split | accepted | complete | live | 2026-10-18 |
| [ADR-0002](ADR-0002-live-agents-from-claude-code-hooks.md) | Claude Code agents appear through an allowlisting hook; access stays open | accepted | complete | inactive | 2026-12-23 |
| [ADR-0003](ADR-0003-estate-map-and-whose-files.md) | The desktop opens on a map of folders, and files that are not the repository's own are told apart | proposed | complete | inactive | 2026-12-23 |
| [ADR-0004](ADR-0004-names-and-who-is-here.md) | A name is a stranger's text, and the server says who is connected | proposed | complete | inactive | 2026-12-24 |
| [ADR-0005](ADR-0005-history-names-only-what-is-on-the-map.md) | The history of agents names only files that are on the map, and visitors cannot push it out | accepted | complete | inactive | 2026-12-24 |
| [ADR-0006](ADR-0006-a-layout-that-has-levelled-off-is-settled.md) | A layout that has levelled off is settled | accepted | complete | inactive | 2026-12-29 |
