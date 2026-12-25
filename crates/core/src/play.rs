//! The multiplayer protocol: lobbies plus a packet relay, so games launched from Condensate can
//! play together without running their own servers.
//!
//! ```text
//! game ──(local WebSocket)── Condensate app ──(wss /api/v1/play)── server ── other players
//! ```
//!
//! A game connects to the Condensate app on its own PC (see "Game connection" below). The app
//! logs it in and forwards everything to the server's `/api/v1/play` socket, so a game never
//! sees the player's login token. Because the app sits in the middle, it can route packets over
//! faster paths without games changing: see "LAN links" below.
//!
//! On either socket, text frames are JSON control messages ([`PlayCommand`] from the game,
//! [`PlayEvent`] to it). Binary frames are game packets with a 6-byte header:
//!
//! ```text
//! [peer: u32 little-endian][channel: u8][mode: u8][payload...]
//! ```
//!
//! Sending, `peer` is the lobby member to send to (0 = everyone else in the lobby). Receiving,
//! it is the member who sent the packet. `mode` is a [`TransferMode`] value. Reliable packets
//! from one member arrive in the order they were sent, and so do unreliable ones on the same
//! channel, but an unreliable packet can overtake a reliable one. Over the server's TCP relay even
//! "unreliable" packets arrive, but they may be dropped when a player's connection falls behind.
//!
//! Two more `mode` values are used between the app and the server, never by games' own packets:
//!
//! - [`MODE_VOICE`]: voice chat. The payload is one 20 ms Opus frame (48 kHz, mono). The app
//!   sends these only while the player is talking; the server forwards them to the other members
//!   whose connection carries voice (see [`PlayCommand::Voice`]), stamped with the speaker.
//! - [`MODE_SCREENSHOT`]: game -> app only. A feedback screenshot: `[meta length: u32 LE][meta
//!   JSON][JPEG]`. The app uploads it to the lobby's feedback recording.
//!
//! ## Feedback recordings
//!
//! The host can turn on feedback recording for a lobby ([`PlayCommand::SetFeedback`]). While it
//! is on, the server saves each member's voice separately (unless they opted out with
//! [`PlayCommand::RecordMe`]) and players can take screenshots with a hotkey. Afterwards the
//! server transcribes the voice, and the game's owner gets a timeline of who said what, with the
//! screenshots in place, to read or hand to an LLM.
//!
//! ## Voice rooms
//!
//! The Condensate app can also connect with no game (leave out `game`), to hold a **voice
//! room**: a lobby that isn't tied to a game, so friends can talk before and while they play.
//! Rooms use the same commands and events as game lobbies; a room connection can only create and
//! join rooms, and a game connection only lobbies for its own game. While the app is in a room it
//! runs voice there instead of in any game lobby.
//!
//! A room's host can record feedback for a game they are playing: [`PlayCommand::SetFeedback`]
//! with `game` set. Everyone's voice in the room goes into the recording, and the app uploads F12
//! screenshots from that game's connections on each member's PC (it tells those games with
//! [`PlayEvent::RoomFeedback`], so they show that recording is on).
//!
//! ## LAN links
//!
//! The apps of two lobby members on the same local network send packets straight to each other.
//! Every pair of members picks its own route, so in a lobby of mostly LAN players and one remote
//! player, only the remote player's traffic goes through the server.
//!
//! When `welcome` says `lan`, the app offers its LAN addresses and certificate
//! ([`PlayCommand::Lan`]). The server introduces every two members of a lobby that made an offer
//! ([`PlayEvent::LanPeer`]), and their apps try to connect (crate `condensate-lan`). The sender
//! announces each switch between the routes with [`PlayCommand::Route`], which the server passes
//! on in order with the relayed packets, so nothing is lost, repeated or reordered when a link
//! comes up or dies. While `direct`, the server also leaves that member out of the sender's
//! broadcasts and voice. Games never see any of these messages.
//!
//! Lobby members are numbered per lobby: the host (whoever created it) is always 1 and everyone
//! else gets 2, 3, ... in join order. When the host leaves, the lobby closes. This matches
//! Godot's client/server model, where the server is peer 1.
//!
//! ## Game connection
//!
//! When Condensate starts a game it sets `CONDENSATE_API` (a `ws://127.0.0.1:<port>/` URL),
//! `CONDENSATE_TOKEN` and `CONDENSATE_GAME` (the game's id). The game connects to
//! `<CONDENSATE_API>?token=<CONDENSATE_TOKEN>`. A game run from its editor has none of these; it
//! reads the port and token from `game-api.json` in the app's config folder (see
//! [`GAME_API_FILE`]) and passes its id as `&game=<id>`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::api::PresenceGame;

/// Size of the binary packet header.
pub const PACKET_HEADER: usize = 6;
/// Largest packet payload the relay accepts.
pub const MAX_PACKET: usize = 1 << 20;
/// Most members a lobby can have.
pub const MAX_MEMBERS: u32 = 64;
/// Largest lobby `data`, as JSON.
pub const MAX_LOBBY_DATA: usize = 8 * 1024;
/// Binary `mode` for voice frames (see the module docs).
pub const MODE_VOICE: u8 = 3;
/// Binary `mode` for feedback screenshots, game -> app (see the module docs).
pub const MODE_SCREENSHOT: u8 = 4;
/// Samples per voice frame: 20 ms at 48 kHz.
pub const VOICE_FRAME: usize = 960;
/// Most addresses in a LAN offer.
pub const MAX_LAN_ADDRS: usize = 8;
/// Written by the app to its config folder: `{"api": "ws://127.0.0.1:<port>/", "token": "..."}`.
/// Lets games run from an editor connect without being launched by Condensate.
pub const GAME_API_FILE: &str = "game-api.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum TransferMode {
    Unreliable = 0,
    UnreliableOrdered = 1,
    Reliable = 2,
}

impl TransferMode {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Unreliable,
            1 => Self::UnreliableOrdered,
            _ => Self::Reliable,
        }
    }
}

/// Who can find and join a lobby without an invite.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LobbyVisibility {
    /// The host's friends see it on their Friends page and can join (and anyone invited).
    #[default]
    Friends,
    /// Only people invited can join.
    InviteOnly,
}

/// Game -> server. `rid` is an optional request id echoed in the reply, so a game can match
/// replies to requests.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PlayCommand {
    /// Create a lobby and join it as its host (member 1). Leaves any current lobby.
    CreateLobby {
        #[serde(default)]
        rid: Option<u64>,
        #[serde(default = "default_max_members")]
        max_members: u32,
        #[serde(default)]
        visibility: LobbyVisibility,
        #[serde(default)]
        data: Map<String, Value>,
    },
    /// Join a lobby by id. Leaves any current lobby.
    JoinLobby {
        #[serde(default)]
        rid: Option<u64>,
        lobby: String,
    },
    LeaveLobby {
        #[serde(default)]
        rid: Option<u64>,
    },
    /// Invite a friend to the current lobby. They get a notification in Condensate.
    Invite {
        #[serde(default)]
        rid: Option<u64>,
        user: String,
    },
    /// Replace the lobby's data (host only). Everyone in the lobby gets [`PlayEvent::LobbyData`].
    SetLobbyData {
        #[serde(default)]
        rid: Option<u64>,
        data: Map<String, Value>,
    },
    /// Remove a member from the lobby (host only).
    Kick {
        #[serde(default)]
        rid: Option<u64>,
        member: u32,
    },
    /// Lobbies for this game that you can join.
    ListLobbies {
        #[serde(default)]
        rid: Option<u64>,
    },
    /// Your friends and what they're doing.
    ListFriends {
        #[serde(default)]
        rid: Option<u64>,
    },
    /// Sent by the app, not games: this connection carries the player's voice. The server only
    /// accepts and forwards voice frames on such connections (one per player at most matters).
    Voice {
        #[serde(default)]
        rid: Option<u64>,
        on: bool,
    },
    /// Host only: start or stop a feedback recording of this lobby. Everyone in the lobby gets
    /// [`PlayEvent::Feedback`].
    SetFeedback {
        #[serde(default)]
        rid: Option<u64>,
        on: bool,
        /// In a voice room: the game the recording is for (required to start one). Game lobbies
        /// always record their own game.
        #[serde(default)]
        game: Option<String>,
    },
    /// Whether to include your voice in the lobby's feedback recordings (on by default).
    RecordMe {
        #[serde(default)]
        rid: Option<u64>,
        on: bool,
    },
    /// Sent by the app, not games: where other members on the same LAN can reach it. Replaces
    /// any earlier offer.
    Lan {
        /// `ip:port` (UDP), best first.
        addrs: Vec<String>,
        /// Hex BLAKE3 of the app's certificate (DER).
        cert: String,
    },
    /// Sent by the app, not games: packets for `member` go over a LAN link from here on
    /// (`direct`), or through the server again. Passed on to them as [`PlayEvent::Route`].
    Route {
        member: u32,
        direct: bool,
        /// The link's id.
        link: u64,
        /// When going back to the server: how many of the link's reliable packets are known to
        /// have arrived. The rest follow through the server.
        #[serde(default)]
        acked: u64,
    },
    /// Keepalive; the connection closes after 90 seconds of silence.
    Ping,
}

fn default_max_members() -> u32 {
    8
}

/// Server (or app) -> game.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PlayEvent {
    /// First message on every connection. `game` is null on a voice room connection.
    Welcome {
        you: PlayUser,
        #[serde(default)]
        game: Option<PresenceGame>,
        /// The server introduces members on the same LAN (see "LAN links" in the module docs).
        #[serde(default)]
        lan: bool,
    },
    /// A request with nothing else to report succeeded.
    Ok {
        #[serde(default)]
        rid: Option<u64>,
    },
    Error {
        #[serde(default)]
        rid: Option<u64>,
        message: String,
    },
    /// You created or joined a lobby. `you` is your member id in it.
    Lobby {
        #[serde(default)]
        rid: Option<u64>,
        lobby: LobbyInfo,
        you: u32,
    },
    Lobbies {
        #[serde(default)]
        rid: Option<u64>,
        lobbies: Vec<LobbySummary>,
    },
    Friends {
        #[serde(default)]
        rid: Option<u64>,
        friends: Vec<PlayFriend>,
    },
    MemberJoined { member: Member },
    MemberLeft { member: u32 },
    /// A member's voice or recording settings changed.
    MemberUpdated { member: Member },
    LobbyData { data: Map<String, Value> },
    /// You're no longer in the lobby: `host_left` or `kicked`.
    LobbyClosed { reason: String },
    /// Sent by the app: the player accepted an invite or clicked Join on a friend, for this game.
    /// The game should join that lobby (when Condensate launched the game for it, this arrives
    /// right after `welcome`).
    JoinRequested { lobby: String },
    /// Sent by the app: the player's voice room started (`session` is set) or stopped recording
    /// feedback for this game. Treat it like [`PlayEvent::Feedback`]: show that recording is on
    /// and let the player take screenshots (the app uploads them to the room's recording).
    RoomFeedback {
        session: Option<String>,
        /// Who started or stopped it (display name), when known.
        #[serde(default)]
        by: String,
    },
    /// To the app, not games: another member that might be on the same LAN. Only sent to
    /// connections that made an offer themselves.
    LanPeer { member: u32, addrs: Vec<String>, cert: String },
    /// To the app, not games: see [`PlayCommand::Route`]. `member` is who sent it.
    Route { member: u32, direct: bool, link: u64, acked: u64 },
    /// Feedback recording started (`session` is set) or stopped (`session` is null).
    Feedback {
        session: Option<String>,
        /// Who started or stopped it.
        by: PlayUser,
        /// The game being recorded, while recording.
        #[serde(default)]
        game: Option<PresenceGame>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayUser {
    pub username: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Member {
    pub id: u32,
    pub username: String,
    pub display_name: String,
    /// Connected to voice chat (through the Condensate app).
    #[serde(default)]
    pub voice: bool,
    /// Included in feedback recordings (players can opt out).
    #[serde(default = "yes")]
    pub recorded: bool,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LobbyInfo {
    pub id: String,
    /// The game's id; empty for a voice room.
    pub game: String,
    pub max_members: u32,
    pub visibility: LobbyVisibility,
    pub members: Vec<Member>,
    pub data: Map<String, Value>,
    /// The feedback recording in progress, if any.
    #[serde(default)]
    pub feedback: Option<String>,
    /// The game that recording is for.
    #[serde(default)]
    pub feedback_game: Option<PresenceGame>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LobbySummary {
    pub id: String,
    pub host: PlayUser,
    pub members: u32,
    pub max_members: u32,
    pub data: Map<String, Value>,
    /// A feedback recording is in progress.
    #[serde(default)]
    pub recording: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayFriend {
    pub username: String,
    pub display_name: String,
    /// online | in_game | offline
    pub status: String,
    /// Game id they're playing, if any.
    pub game: Option<String>,
    /// A lobby of theirs you can join, if any.
    pub lobby: Option<String>,
}

/// Build a packet frame.
pub fn encode_packet(peer: u32, channel: u8, mode: TransferMode, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(PACKET_HEADER + payload.len());
    out.extend_from_slice(&peer.to_le_bytes());
    out.push(channel);
    out.push(mode as u8);
    out.extend_from_slice(payload);
    out
}

/// Split a packet frame into (peer, channel, mode, payload).
pub fn decode_packet(frame: &[u8]) -> Option<(u32, u8, TransferMode, &[u8])> {
    if frame.len() < PACKET_HEADER {
        return None;
    }
    let peer = u32::from_le_bytes(frame[0..4].try_into().ok()?);
    Some((peer, frame[4], TransferMode::from_u8(frame[5]), &frame[PACKET_HEADER..]))
}
