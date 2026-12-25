//! Routes one play connection's packets: over a LAN link to members that have one, and through the
//! server to everyone else.
//!
//! Reliable packets must arrive once, in order, whichever way they go:
//!
//! - **Server -> link.** The sender announces the switch through the server (`route`, `direct`),
//!   behind everything it already relayed. The receiver holds what arrives on the link until it
//!   sees that.
//! - **Link -> server.** The receiver acknowledges reliable packets, and the sender keeps the rest.
//!   When the link dies, the sender announces the switch with how many were acknowledged, then
//!   relays the others. The receiver skips the ones it did get.
//!
//! A pair makes a new link only after both have announced leaving the old one.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use bytes::{BufMut, Bytes, BytesMut};
use condensate_core::play::{PlayCommand, PlayEvent, TransferMode, MAX_PACKET, MODE_SCREENSHOT, MODE_VOICE, PACKET_HEADER};
use quinn::Connection;
use tokio::sync::mpsc;
use tokio::task::AbortHandle;
use tokio::time::{Instant, Interval, MissedTickBehavior};

use crate::node::{LanNode, NewLink, ATTEMPT};

/// Stop taking packets from the game while this many bytes wait for an acknowledgement.
const MAX_UNACKED: usize = 8 << 20;
/// Drop unreliable packets too big for a datagram while this many bytes wait to be sent.
const MAX_QUEUED: usize = 4 << 20;
/// Acknowledge at least this often (and on every tick).
const ACK_BYTES: usize = 512 << 10;
const ACK_PACKETS: u64 = 64;
/// A link that acknowledges nothing for this long, with packets waiting, is dropped.
const STALLED: Duration = Duration::from_secs(5);
const TICK: Duration = Duration::from_millis(100);
/// Waits before each try at making a link. Most members aren't on the same LAN, so give up soon;
/// a changed address or a link that worked before starts over.
const RETRY: [Duration; 3] = [Duration::ZERO, Duration::from_secs(5), Duration::from_secs(20)];
/// How often to check whether this PC's addresses changed.
const REFRESH: Duration = Duration::from_secs(10);

// What a record on the link's stream holds: `[length: u32][kind: u8][...]`.
/// `[channel][mode][payload]`: a reliable packet.
const PACKET: u8 = 0;
/// `[count: u64]`: reliable packets received on this link so far.
const ACK: u8 = 1;
/// `[seq: u32][channel][mode][payload]`: an unreliable packet too big for a datagram. Datagrams
/// hold the same, without length and kind.
const LOOSE: u8 = 2;

/// What the connection must do next, in this order.
#[derive(Debug, Clone, PartialEq)]
pub enum Output {
    /// A packet from another member, for the game.
    Game(Bytes),
    /// A voice frame from another member.
    Voice(Bytes),
    /// A command for the server.
    Command(String),
    /// A packet for the server to pass on.
    Relay(Bytes),
}

pub(crate) enum LinkEvent {
    Accepted { member: u32, cert: String, link: NewLink },
    Dialed { member: u32, link: NewLink },
    Record { member: u32, link: u64, kind: u8, data: Bytes },
    Down { member: u32, link: u64 },
}

pub struct Router {
    node: Option<Arc<LanNode>>,
    /// Lobby id and this connection's member id.
    lobby: Option<(String, u32)>,
    /// Everyone else in the lobby.
    peers: BTreeMap<u32, Peer>,
    events: mpsc::Sender<LinkEvent>,
    incoming: mpsc::Receiver<LinkEvent>,
    tick: Interval,
    offered: Option<(Vec<String>, Instant)>,
    out: Vec<Output>,
}

#[derive(Default)]
struct Peer {
    offer: Option<(Vec<SocketAddr>, String)>,
    link: Option<Link>,
    /// A link they made that can't be used yet.
    early: Option<(String, NewLink)>,
    /// The link they said they are sending on.
    sends_on: Option<u64>,
    /// The last link that died, and how many reliable packets it delivered.
    last: Option<(u64, u64)>,
    /// Relayed reliable packets to ignore: they already arrived on a link.
    skip: u64,
    tries: usize,
    next_try: Option<Instant>,
    attempt: Attempt,
}

/// A running attempt to make a link; stops when dropped.
#[derive(Default)]
struct Attempt(Option<AbortHandle>);

impl Drop for Attempt {
    fn drop(&mut self) {
        if let Some(h) = &self.0 {
            h.abort();
        }
    }
}

struct Link {
    id: u64,
    conn: Connection,
    writer: mpsc::UnboundedSender<Record>,
    queued: Arc<AtomicUsize>,
    /// Reliable packets sent and not acknowledged yet, as the game sent them.
    unacked: VecDeque<Bytes>,
    unacked_bytes: usize,
    acked: u64,
    /// When something was last acknowledged (or nothing was waiting).
    progress: Instant,
    /// Reliable packets passed on to the game.
    received: u64,
    received_bytes: usize,
    ack_sent: u64,
    /// Arrived before the sender's announcement came through the server.
    held: Vec<(u8, Bytes)>,
    seq_out: HashMap<(bool, u8), u32>,
    seq_in: HashMap<(bool, u8), u32>,
}

struct Record {
    head: Bytes,
    body: Bytes,
}

fn record(kind: u8, extra: &[u8], body: Bytes) -> Record {
    let mut head = BytesMut::with_capacity(5 + extra.len());
    head.put_u32_le((1 + extra.len() + body.len()) as u32);
    head.put_u8(kind);
    head.put_slice(extra);
    Record { head: head.freeze(), body }
}

/// Reliable for the relay: sent in order and never dropped.
fn is_reliable(mode: u8) -> bool {
    mode != MODE_VOICE && mode != MODE_SCREENSHOT && TransferMode::from_u8(mode) == TransferMode::Reliable
}

fn with_peer(frame: &[u8], peer: u32) -> Bytes {
    let mut out = BytesMut::from(frame);
    out[0..4].copy_from_slice(&peer.to_le_bytes());
    out.freeze()
}

/// A packet for the game: `rest` is `[channel][mode][payload]`.
fn from_member(member: u32, rest: &[u8]) -> Bytes {
    let mut out = BytesMut::with_capacity(4 + rest.len());
    out.put_u32_le(member);
    out.put_slice(rest);
    out.freeze()
}

impl Link {
    fn send(&mut self, frame: &Bytes) {
        let mode = frame[5];
        if is_reliable(mode) {
            if self.unacked.is_empty() {
                self.progress = Instant::now();
            }
            self.unacked.push_back(frame.clone());
            self.unacked_bytes += frame.len();
            self.write(record(PACKET, &[], frame.slice(4..)));
            return;
        }
        let seq = self.seq_out.entry((mode == MODE_VOICE, frame[4])).or_default();
        *seq = seq.wrapping_add(1);
        let seq = seq.to_le_bytes();
        if self.conn.max_datagram_size().is_some_and(|max| frame.len() <= max) {
            let mut data = BytesMut::with_capacity(frame.len());
            data.put_slice(&seq);
            data.put_slice(&frame[4..]);
            let _ = self.conn.send_datagram(data.freeze());
        } else if self.queued.load(Ordering::Relaxed) < MAX_QUEUED {
            self.write(record(LOOSE, &seq, frame.slice(4..)));
        }
    }

    fn write(&self, r: Record) {
        self.queued.fetch_add(r.head.len() + r.body.len(), Ordering::Relaxed);
        let _ = self.writer.send(r);
    }

    fn ack(&mut self) {
        if self.received > self.ack_sent {
            self.ack_sent = self.received;
            self.received_bytes = 0;
            self.write(record(ACK, &self.received.to_le_bytes(), Bytes::new()));
        }
    }

    fn on_ack(&mut self, count: u64) {
        while self.acked < count {
            let Some(frame) = self.unacked.pop_front() else { break };
            self.unacked_bytes -= frame.len();
            self.acked += 1;
            self.progress = Instant::now();
        }
    }

    /// A packet from the member, which has announced this link.
    fn deliver(&mut self, member: u32, kind: u8, data: &[u8], out: &mut Vec<Output>) {
        if kind == PACKET {
            self.received += 1;
            self.received_bytes += data.len();
            out.push(Output::Game(from_member(member, data)));
            if self.received - self.ack_sent >= ACK_PACKETS || self.received_bytes >= ACK_BYTES {
                self.ack();
            }
            return;
        }
        let (seq, rest) = data.split_at(4);
        let seq = u32::from_le_bytes(seq.try_into().unwrap());
        let voice = rest[1] == MODE_VOICE;
        // Datagrams can overtake each other; late ones are dropped.
        if let Some(last) = self.seq_in.get_mut(&(voice, rest[0])) {
            if seq.wrapping_sub(*last) as i32 <= 0 {
                return;
            }
            *last = seq;
        } else {
            self.seq_in.insert((voice, rest[0]), seq);
        }
        let frame = from_member(member, rest);
        out.push(if voice { Output::Voice(frame) } else { Output::Game(frame) });
    }
}

impl Router {
    /// Without a node, everything goes through the server.
    pub fn new(node: Option<Arc<LanNode>>) -> Self {
        let (events, incoming) = mpsc::channel(1024);
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        Self { node, lobby: None, peers: BTreeMap::new(), events, incoming, tick, offered: None, out: vec![] }
    }

    /// Members reached over the LAN right now.
    pub fn linked(&self) -> Vec<u32> {
        self.peers.iter().filter(|(_, p)| p.link.is_some()).map(|(m, _)| *m).collect()
    }

    /// A link has more waiting than it should: don't take more packets from the game until
    /// [`Self::next`] returns.
    pub fn congested(&self) -> bool {
        self.peers.values().filter_map(|p| p.link.as_ref()).any(|l| l.unacked_bytes > MAX_UNACKED)
    }

    /// Everything to do after calling one of the `on_` methods.
    pub fn take(&mut self) -> Vec<Output> {
        std::mem::take(&mut self.out)
    }

    /// Wait for the links. Cancel-safe. Returns when there's something to do, or when
    /// [`Self::linked`] or [`Self::congested`] may have changed.
    pub async fn next(&mut self) -> Vec<Output> {
        tokio::select! {
            Some(event) = self.incoming.recv() => {
                self.on_link(event);
                // Take what else is there, to send it on together.
                for _ in 0..64 {
                    let Ok(event) = self.incoming.try_recv() else { break };
                    self.on_link(event);
                }
            }
            _ = self.tick.tick(), if !self.peers.is_empty() => self.on_tick(),
        }
        self.take()
    }

    /// A message from the server. Returns true for the ones games must not see.
    pub fn on_event(&mut self, event: &PlayEvent) -> bool {
        match event {
            PlayEvent::Welcome { lan: true, .. } => self.offer(),
            PlayEvent::Lobby { lobby, you, .. } => {
                self.leave();
                self.lobby = Some((lobby.id.clone(), *you));
                for m in lobby.members.iter().filter(|m| m.id != *you) {
                    self.peers.insert(m.id, Peer::default());
                }
                if let Some(node) = &self.node {
                    node.register(&lobby.id, *you, self.events.clone());
                }
            }
            PlayEvent::MemberJoined { member } => {
                self.peers.entry(member.id).or_default();
            }
            PlayEvent::MemberLeft { member } => {
                self.peers.remove(member);
            }
            PlayEvent::LobbyClosed { .. } => self.leave(),
            PlayEvent::LanPeer { member, addrs, cert } => {
                self.on_offer(*member, addrs, cert);
                return true;
            }
            PlayEvent::Route { member, direct, link, acked } => {
                self.on_route(*member, *direct, *link, *acked);
                return true;
            }
            _ => {}
        }
        false
    }

    /// This connection left its lobby. Links finish sending what they have, then close.
    pub fn leave(&mut self) {
        self.peers.clear();
        if let (Some(node), Some((lobby, me))) = (&self.node, self.lobby.take()) {
            node.unregister(&lobby, me);
        }
    }

    /// A packet from the game (or a voice frame from the app), for a member or everyone (0).
    pub fn on_send(&mut self, frame: Bytes) {
        if frame.len() < PACKET_HEADER || frame.len() > MAX_PACKET + PACKET_HEADER {
            return self.out.push(Output::Relay(frame)); // the server's to refuse
        }
        let target = u32::from_le_bytes(frame[0..4].try_into().unwrap());
        if target != 0 {
            match self.peers.get_mut(&target).and_then(|p| p.link.as_mut()) {
                Some(link) => link.send(&frame),
                None => self.out.push(Output::Relay(frame)),
            }
            return;
        }
        let mut relay = self.peers.is_empty();
        for peer in self.peers.values_mut() {
            match &mut peer.link {
                Some(link) => link.send(&frame),
                None => relay = true,
            }
        }
        // The server leaves out linked members. It always gets voice, for feedback recordings.
        if relay || frame[5] == MODE_VOICE {
            self.out.push(Output::Relay(frame));
        }
    }

    /// A packet the server relayed. Returns false if it already arrived over a link.
    pub fn on_relayed(&mut self, frame: &[u8]) -> bool {
        if frame.len() < PACKET_HEADER || !is_reliable(frame[5]) {
            return true;
        }
        let from = u32::from_le_bytes(frame[0..4].try_into().unwrap());
        match self.peers.get_mut(&from) {
            Some(peer) if peer.skip > 0 => {
                peer.skip -= 1;
                false
            }
            _ => true,
        }
    }

    /// Break every link as if the network failed (tests).
    #[doc(hidden)]
    pub fn cut_links(&self) {
        for link in self.peers.values().filter_map(|p| p.link.as_ref()) {
            link.conn.close(0u8.into(), b"cut");
        }
    }

    fn command(&mut self, cmd: PlayCommand) {
        if let Ok(text) = serde_json::to_string(&cmd) {
            self.out.push(Output::Command(text));
        }
    }

    fn offer(&mut self) {
        let Some(node) = &self.node else { return };
        let (addrs, cert) = (node.addrs(), node.cert().to_string());
        self.offered = Some((addrs.clone(), Instant::now()));
        self.command(PlayCommand::Lan { addrs, cert });
    }

    fn on_offer(&mut self, member: u32, addrs: &[String], cert: &str) {
        let Some(peer) = self.peers.get_mut(&member) else { return };
        let addrs: Vec<SocketAddr> = addrs.iter().filter_map(|a| a.parse().ok()).collect();
        peer.offer = Some((addrs, cert.to_string()));
        peer.tries = 0;
        peer.next_try = Some(Instant::now());
        self.use_early(member);
        self.try_link(member);
    }

    fn on_route(&mut self, member: u32, direct: bool, link: u64, acked: u64) {
        let Some(peer) = self.peers.get_mut(&member) else { return };
        if direct {
            peer.sends_on = Some(link);
            if let Some(l) = peer.link.as_mut().filter(|l| l.id == link) {
                for (kind, data) in std::mem::take(&mut l.held) {
                    l.deliver(member, kind, &data, &mut self.out);
                }
            }
            return;
        }
        // They gave up on the link; so do we, before anything else from it is handled.
        if peer.link.as_ref().is_some_and(|l| l.id == link) {
            self.drop_link(member);
        }
        let Some(peer) = self.peers.get_mut(&member) else { return };
        let received = peer.last.filter(|(id, _)| *id == link).map_or(0, |(_, n)| n);
        peer.skip = received.saturating_sub(acked);
        peer.sends_on = None;
        self.use_early(member);
    }

    fn on_link(&mut self, event: LinkEvent) {
        match event {
            LinkEvent::Accepted { member, cert, link } => {
                if let Some(peer) = self.peers.get_mut(&member) {
                    peer.early = Some((cert, link));
                    self.use_early(member);
                }
            }
            LinkEvent::Dialed { member, link } => {
                if self.peers.get(&member).is_some_and(|p| p.can_use(link.id)) {
                    self.link_up(member, link);
                }
            }
            LinkEvent::Record { member, link, kind, data } => {
                let Some(peer) = self.peers.get_mut(&member) else { return };
                let Some(l) = peer.link.as_mut().filter(|l| l.id == link) else { return };
                if kind == ACK {
                    l.on_ack(u64::from_le_bytes(data[..].try_into().unwrap_or_default()));
                } else if peer.sends_on == Some(link) {
                    l.deliver(member, kind, &data, &mut self.out);
                } else {
                    l.held.push((kind, data));
                }
            }
            LinkEvent::Down { member, link } => {
                if self.peers.get(&member).and_then(|p| p.link.as_ref()).is_some_and(|l| l.id == link) {
                    self.drop_link(member);
                }
            }
        }
    }

    fn on_tick(&mut self) {
        let now = Instant::now();
        let mut stalled = vec![];
        let mut due = vec![];
        for (member, peer) in &mut self.peers {
            if let Some(link) = &mut peer.link {
                link.ack();
                if !link.unacked.is_empty() && link.progress.elapsed() > STALLED {
                    stalled.push(*member);
                }
            } else if peer.next_try.is_some_and(|at| at <= now) {
                due.push(*member);
            }
        }
        for member in stalled {
            self.drop_link(member);
        }
        for member in due {
            self.try_link(member);
        }
        // Moved to another network? Members then get the new addresses and try again.
        if let (Some(node), Some((addrs, at))) = (&self.node, &mut self.offered) {
            if at.elapsed() > REFRESH {
                *at = now;
                if node.addrs() != *addrs {
                    self.offer();
                }
            }
        }
    }

    /// Start using a link the member made, once that's possible.
    fn use_early(&mut self, member: u32) {
        let Some(peer) = self.peers.get_mut(&member) else { return };
        let Some((cert, link)) = &peer.early else { return };
        let Some((_, expected)) = &peer.offer else { return };
        if cert != expected {
            peer.early = None;
        } else if peer.can_use(link.id) {
            let (_, link) = peer.early.take().unwrap();
            self.link_up(member, link);
            // Tells the member's `dial` that the link is ready.
            let link = self.peers[&member].link.as_ref().unwrap();
            link.write(Record { head: Bytes::from_static(&[1]), body: Bytes::new() });
        }
    }

    /// Try to reach a member. The lower member id connects; the other opens its firewall.
    fn try_link(&mut self, member: u32) {
        let (Some(node), Some((lobby, me))) = (self.node.clone(), self.lobby.clone()) else { return };
        let Some(peer) = self.peers.get_mut(&member) else { return };
        let Some((addrs, cert)) = peer.offer.clone() else { return };
        if peer.link.is_some() || peer.tries >= RETRY.len() {
            peer.next_try = None;
            return;
        }
        peer.tries += 1;
        peer.next_try = RETRY.get(peer.tries).map(|d| Instant::now() + *d);
        let events = self.events.clone();
        let task = tokio::spawn(async move {
            if me > member {
                return node.punch(addrs).await;
            }
            if let Ok(Ok(link)) = tokio::time::timeout(ATTEMPT, node.dial(addrs, cert, lobby, me, member)).await {
                let _ = events.send(LinkEvent::Dialed { member, link }).await;
            }
        });
        peer.attempt = Attempt(Some(task.abort_handle()));
    }

    fn link_up(&mut self, member: u32, new: NewLink) {
        let Some(peer) = self.peers.get_mut(&member) else { return };
        let (writer, records) = mpsc::unbounded_channel();
        let queued = Arc::new(AtomicUsize::new(0));
        tokio::spawn(write(new.send, records, queued.clone(), new.conn.clone()));
        tokio::spawn(read_stream(new.recv, member, new.id, self.events.clone()));
        tokio::spawn(read_datagrams(new.conn.clone(), member, new.id, self.events.clone()));
        let id = new.id;
        peer.link = Some(Link {
            id,
            conn: new.conn,
            writer,
            queued,
            unacked: VecDeque::new(),
            unacked_bytes: 0,
            acked: 0,
            progress: Instant::now(),
            received: 0,
            received_bytes: 0,
            ack_sent: 0,
            held: vec![],
            seq_out: HashMap::new(),
            seq_in: HashMap::new(),
        });
        peer.next_try = None;
        self.command(PlayCommand::Route { member, direct: true, link: id, acked: 0 });
    }

    /// Go back to the server for a member, resending what may not have arrived.
    fn drop_link(&mut self, member: u32) {
        let Some(peer) = self.peers.get_mut(&member) else { return };
        let Some(link) = peer.link.take() else { return };
        link.conn.close(0u8.into(), b"down");
        peer.last = Some((link.id, link.received));
        // It worked before, so it's worth trying again soon.
        peer.tries = 0;
        peer.next_try = Some(Instant::now() + Duration::from_secs(1));
        self.command(PlayCommand::Route { member, direct: false, link: link.id, acked: link.acked });
        for frame in link.unacked {
            self.out.push(Output::Relay(with_peer(&frame, member)));
        }
    }
}

impl Peer {
    /// Whether a new link can be used: both have left the last one. (They may have already
    /// announced the new one.)
    fn can_use(&self, link: u64) -> bool {
        self.link.is_none() && self.sends_on.map_or(true, |id| id == link)
    }
}

impl Drop for Router {
    fn drop(&mut self) {
        self.leave();
    }
}

/// Write records until the router lets go of the link, then finish and close it.
async fn write(mut send: quinn::SendStream, mut records: mpsc::UnboundedReceiver<Record>, queued: Arc<AtomicUsize>, conn: Connection) {
    while let Some(Record { head, body }) = records.recv().await {
        let len = head.len() + body.len();
        if send.write_all_chunks(&mut [head, body]).await.is_err() {
            return;
        }
        queued.fetch_sub(len, Ordering::Relaxed);
    }
    let _ = send.finish();
    let _ = tokio::time::timeout(Duration::from_secs(2), send.stopped()).await;
    conn.close(0u8.into(), b"left");
}

async fn read_stream(mut recv: quinn::RecvStream, member: u32, link: u64, events: mpsc::Sender<LinkEvent>) {
    let mut head = [0u8; 5];
    while recv.read_exact(&mut head).await.is_ok() {
        let len = u32::from_le_bytes(head[0..4].try_into().unwrap()) as usize;
        let kind = head[4];
        let min = match kind {
            PACKET => 2,
            ACK => 8,
            LOOSE => 6,
            _ => break,
        };
        if len < 1 + min || len > MAX_PACKET + 16 {
            break;
        }
        let mut data = BytesMut::zeroed(len - 1);
        if recv.read_exact(&mut data).await.is_err() {
            break;
        }
        if events.send(LinkEvent::Record { member, link, kind, data: data.freeze() }).await.is_err() {
            return;
        }
    }
    let _ = events.send(LinkEvent::Down { member, link }).await;
}

async fn read_datagrams(conn: Connection, member: u32, link: u64, events: mpsc::Sender<LinkEvent>) {
    while let Ok(data) = conn.read_datagram().await {
        if data.len() >= 6 && events.send(LinkEvent::Record { member, link, kind: LOOSE, data }).await.is_err() {
            return;
        }
    }
    // The stream reader reports the end, after passing on what it still has.
}
