//! JSON event shapes for the desktop `/ws/events` channel.
//!
//! Binary position frames carry geometry; everything richer (presence, captions,
//! query results, floor state) is JSON here. The TypeScript client mirrors these
//! types in `client/src/codescape/protocol.ts`.

use serde::{Deserialize, Serialize};

use crate::delta::GraphDelta;

/// What an actor did to a node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PresenceKind {
    /// Read, Grep, Glob, hover, select.
    Query,
    /// Edit of an existing file.
    Update,
    /// Write of a new file.
    Create,
    /// Deletion.
    Delete,
    /// A spoken or typed utterance anchored at the actor's focus.
    Say,
    /// Focus moved (camera or selection).
    Focus,
}

/// One actor action resolved onto graph nodes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PresenceEvent {
    /// Interned actor id (shares the node id space, flagged as agent on the binary wire).
    pub actor: u32,
    /// Display name (`claude:tab0`, `john`…).
    pub actor_label: String,
    /// The server's number for one of several people whose names read alike; no part
    /// of the name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_number: Option<u32>,
    /// `agent` for what the ingest listener reported, `human` for a connection. The
    /// server decides it from where the actor came, never from a name.
    pub actor_kind: String,
    /// What happened.
    pub kind: PresenceKind,
    /// Wire ids the action touched (files or symbols).
    pub node_ids: Vec<u32>,
    /// Repository-relative paths, when the action had them.
    pub paths: Vec<String>,
    /// Redacted text for `Say`, or the tool name otherwise.
    pub text: Option<String>,
    /// Unix milliseconds.
    pub ts_ms: u64,
    /// What an agent is doing. Set only for events from the ingest listener.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentState>,
}

/// What an agent is doing, for events reported by its hook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentState {
    /// `read`, `search`, `edit`, `write`, `run`, `delegate`, `web`, `tool`,
    /// `thinking`, `started`, `idle` or `left`.
    pub action: String,
    /// For a subagent, the label of the session that started it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
}

/// Live caption from the voice pipeline.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CaptionEvent {
    /// Speaker actor id.
    pub actor: u32,
    /// Transcript so far.
    pub text: String,
    /// `true` while words are still arriving.
    pub partial: bool,
    /// Unix milliseconds.
    pub ts_ms: u64,
}

/// Who holds the single ASR floor.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum FloorState {
    /// Nobody is speaking.
    Free,
    /// `holder` has the floor; `queue` waits behind.
    Held {
        /// Actor holding the floor.
        holder: u32,
        /// Actors waiting, in order.
        queue: Vec<u32>,
    },
    /// The shared ASR is serving another consumer (agentbox voice).
    Busy,
}

/// Result of a graph query (`focus`, `callers`, `affected`, `path`, `explain`…).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct QueryResult {
    /// The command as parsed, for the UI to echo.
    pub command: String,
    /// Nodes to highlight, most relevant first.
    pub node_ids: Vec<u32>,
    /// Edges to highlight as `(source, target)`.
    pub edge_pairs: Vec<(u32, u32)>,
    /// Ordered path when the query was a path search.
    pub path: Vec<u32>,
    /// Candidates offered for disambiguation (`label`, id).
    pub candidates: Vec<(String, u32)>,
    /// Spoken/printed answer.
    pub answer: String,
    /// The actors that a name in the command means: one to follow, or several when
    /// the name does not tell them apart.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actors: Vec<u32>,
    /// The words answered: an answer that needs no model can overtake one that does.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub asked: String,
}

/// Every message the server sends on `/ws/events`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "type")]
pub enum ServerEvent {
    /// First message after connect.
    Hello {
        /// Repository label.
        repo: String,
        /// Interner epoch of the ids in use.
        epoch: u32,
        /// Current revision.
        revision: u64,
        /// Node and edge counts.
        nodes: usize,
        /// Edge count.
        edges: usize,
        /// `cpu` or `cuda`.
        engine: String,
        /// Every scene this server serves, the current one included, in
        /// configuration order (the first is the default scene).
        #[serde(default)]
        repos: Vec<String>,
        /// This run of the server, at random. Actor ids are never given to a second
        /// actor within a run and mean nothing in another.
        #[serde(default)]
        boot: String,
        /// Server version.
        version: String,
    },
    /// Topology changed.
    Delta(GraphDelta),
    /// Layout has settled (kinetic energy below threshold).
    Settled {
        /// Revision the layout settled for.
        revision: u64,
    },
    /// Someone touched the graph.
    Presence(PresenceEvent),
    /// Live caption.
    Caption(CaptionEvent),
    /// Floor state changed.
    Floor(FloorState),
    /// Answer to a query from this client.
    Query(QueryResult),
    /// The client is behind by this many frames; it may be downgraded to keyframes.
    Lag {
        /// Frames outstanding.
        behind: u32,
    },
    /// Extraction progress during a cold build.
    Progress {
        /// Phase name.
        phase: String,
        /// Done so far.
        done: u64,
        /// Total when known.
        total: Option<u64>,
    },
    /// Sent on connect, and to a client that missed events: the agents here
    /// now, as their recent events.
    Roster {
        /// Recent events of every agent present, oldest first.
        agents: Vec<PresenceEvent>,
        /// Whether this server accepts agent activity at all.
        feed: bool,
        /// When the last activity arrived; `None` when none has since boot.
        last_activity_ms: Option<u64>,
    },
    /// What this client is called, on connect and after every `hello`: the name
    /// it asked for as others see it, or the one it keeps if that was refused.
    You {
        /// Its actor id.
        actor: u32,
        /// Its name.
        name: String,
        /// As in [`PresenceEvent::actor_number`].
        #[serde(default, skip_serializing_if = "Option::is_none")]
        number: Option<u32>,
    },
    /// The people connected now, whenever that changes: a `focus` event each,
    /// with no node for someone looking at nothing.
    People {
        /// In id order.
        people: Vec<PresenceEvent>,
    },
    /// Something went wrong with the client's last request.
    Error {
        /// Human-readable message.
        message: String,
    },
}

/// Every message a client sends on `/ws/events`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "type")]
pub enum ClientEvent {
    /// Identify (display name; `agent` or `human`).
    Hello {
        /// Display name.
        name: String,
        /// Actor kind.
        kind: String,
        /// The browser's random token (32 hex digits), which makes its pages, reloads
        /// and voice one person. It is told to nobody.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        browser: Option<String>,
    },
    /// Typed command in the same grammar as voice.
    Command {
        /// The utterance.
        text: String,
    },
    /// Selection or camera focus moved.
    Focus {
        /// Focused node, 0 to clear.
        node_id: u32,
    },
    /// Request the ASR floor (push-to-talk pressed) or release it.
    Floor {
        /// `true` to request, `false` to release.
        request: bool,
    },
    /// Which LOD tier and focus files this client wants on the binary channel.
    View {
        /// `l0`, `l1` or `l2`.
        tier: String,
        /// Files whose symbols should be included.
        focus_files: Vec<u32>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_are_tagged_snake_case_json() {
        let e = ServerEvent::Floor(FloorState::Held {
            holder: 3,
            queue: vec![4],
        });
        let j = serde_json::to_string(&e).unwrap();
        assert_eq!(
            j,
            r#"{"type":"floor","state":"held","holder":3,"queue":[4]}"#
        );
        let c: ClientEvent =
            serde_json::from_str(r#"{"type":"command","text":"focus main"}"#).unwrap();
        assert_eq!(
            c,
            ClientEvent::Command {
                text: "focus main".into()
            }
        );
        let back: ServerEvent = serde_json::from_str(&j).unwrap();
        assert_eq!(back, e);
    }
}
