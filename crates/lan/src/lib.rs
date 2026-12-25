//! Direct links between lobby members on the same local network, so their game packets don't go
//! through the server and back.
//!
//! Each pair of members picks its own route, as ICE (WebRTC) and Steam's networking do: a lobby
//! of four people on one LAN and one remote player uses links among the four, and the server for
//! everything to and from the fifth. See "LAN links" in `condensate_core::play` for the messages.
//!
//! - [`LanNode`] ([`node`]): one per app. A UDP socket speaking QUIC, which gives reliable
//!   streams, unreliable datagrams and encryption. Both ends of a pair send from this one socket,
//!   so each PC's firewall sees the other's packets as answers and no exception is needed.
//! - [`Router`] ([`router`]): one per play connection. Decides, packet by packet, between the link
//!   and the server, and keeps reliable packets complete and in order across switches.

pub mod node;
pub mod router;

pub use node::LanNode;
pub use router::{Output, Router};
