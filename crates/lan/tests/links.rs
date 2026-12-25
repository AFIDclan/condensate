//! Routers playing together through a stand-in for the server that has some latency, like the
//! real one: `crates/server/src/play.rs` does the same with real sockets.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use condensate_core::play::*;
use condensate_lan::{LanNode, Output, Router};
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout, Instant};

const LATENCY: Duration = Duration::from_millis(30);

enum FromServer {
    Event(PlayEvent),
    Packet(Bytes),
}

/// The server's side of a lobby: relays, and passes on offers and routes.
#[derive(Default)]
struct Server {
    to: HashMap<u32, mpsc::UnboundedSender<(Instant, FromServer)>>,
    offers: HashMap<u32, (Vec<String>, String)>,
    direct: HashMap<u32, HashSet<u32>>,
    relayed: usize,
    /// Pass on offers with the wrong certificate.
    forge: bool,
}

impl Server {
    fn send(&self, to: u32, msg: FromServer) {
        if let Some(tx) = self.to.get(&to) {
            let _ = tx.send((Instant::now() + LATENCY, msg));
        }
    }

    fn command(&mut self, me: u32, text: &str) {
        match serde_json::from_str(text).unwrap() {
            PlayCommand::Lan { addrs, mut cert } => {
                if self.forge {
                    cert = "ab".repeat(32);
                }
                for (other, (a, c)) in self.offers.clone() {
                    self.send(me, FromServer::Event(PlayEvent::LanPeer { member: other, addrs: a, cert: c }));
                    self.send(other, FromServer::Event(PlayEvent::LanPeer { member: me, addrs: addrs.clone(), cert: cert.clone() }));
                }
                self.offers.insert(me, (addrs, cert));
            }
            PlayCommand::Route { member, direct, link, acked } => {
                let set = self.direct.entry(me).or_default();
                if direct { set.insert(member) } else { set.remove(&member) };
                self.send(member, FromServer::Event(PlayEvent::Route { member: me, direct, link, acked }));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    fn relay(&mut self, me: u32, frame: &[u8]) {
        self.relayed += 1;
        let (target, channel, mode, payload) = decode_packet(frame).unwrap();
        let out = Bytes::from(encode_packet(me, channel, mode, payload));
        let members: Vec<u32> = self.to.keys().copied().collect();
        for m in members {
            let direct = self.direct.get(&me).is_some_and(|d| d.contains(&m));
            if m == target || (target == 0 && m != me && !direct) {
                self.send(m, FromServer::Packet(out.clone()));
            }
        }
    }
}

/// One player: the loop in `game_api.rs`, without a game.
struct Player {
    send: mpsc::UnboundedSender<Bytes>,
    got: mpsc::UnboundedReceiver<Bytes>,
    linked: Arc<Mutex<Vec<u32>>>,
    cut: mpsc::UnboundedSender<()>,
}

fn join(server: &Arc<Mutex<Server>>, me: u32, everyone: &[u32], lan: bool) -> Player {
    let node = lan.then(|| LanNode::start_on(Some(vec![IpAddr::V4(Ipv4Addr::LOCALHOST)])).unwrap());
    let (to_me, mut on_the_way) = mpsc::unbounded_channel();
    let (arrive, mut from_server) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Some((at, msg)) = on_the_way.recv().await {
            tokio::time::sleep_until(at).await;
            let _ = arrive.send(msg);
        }
    });
    server.lock().unwrap().to.insert(me, to_me);
    let (send, mut to_send) = mpsc::unbounded_channel::<Bytes>();
    let (got_tx, got) = mpsc::unbounded_channel();
    let (cut, mut cuts) = mpsc::unbounded_channel();
    let linked = Arc::new(Mutex::new(vec![]));
    let user = |id: u32| Member { id, username: format!("u{id}"), display_name: format!("U{id}"), voice: false, recorded: true };
    let lobby = LobbyInfo {
        id: "test".into(),
        game: "g".into(),
        max_members: 8,
        visibility: LobbyVisibility::Friends,
        members: everyone.iter().map(|id| user(*id)).collect(),
        data: Default::default(),
        feedback: None,
        feedback_game: None,
    };
    let (server, linked2) = (server.clone(), linked.clone());
    tokio::spawn(async move {
        let mut router = Router::new(node);
        router.on_event(&PlayEvent::Lobby { rid: None, lobby, you: me });
        router.on_event(&PlayEvent::Welcome { you: PlayUser { username: "u".into(), display_name: "U".into() }, game: None, lan: true });
        loop {
            for out in router.take() {
                perform(&server, me, &got_tx, out);
            }
            let outs = tokio::select! {
                msg = from_server.recv() => {
                    let Some(msg) = msg else { return };
                    match msg {
                        FromServer::Event(e) => { router.on_event(&e); }
                        FromServer::Packet(p) => if router.on_relayed(&p) { let _ = got_tx.send(p); }
                    }
                    router.take()
                }
                frame = to_send.recv(), if !router.congested() => {
                    let Some(frame) = frame else { return };
                    router.on_send(frame);
                    router.take()
                }
                Some(()) = cuts.recv() => { router.cut_links(); vec![] }
                outs = router.next() => outs,
            };
            for out in outs {
                perform(&server, me, &got_tx, out);
            }
            *linked2.lock().unwrap() = router.linked();
        }
    });
    Player { send, got, linked, cut }
}

fn perform(server: &Mutex<Server>, me: u32, got: &mpsc::UnboundedSender<Bytes>, out: Output) {
    match out {
        Output::Game(f) | Output::Voice(f) => drop(got.send(f)),
        Output::Command(c) => server.lock().unwrap().command(me, &c),
        Output::Relay(f) => server.lock().unwrap().relay(me, &f),
    }
}

impl Player {
    fn send(&self, to: u32, mode: TransferMode, payload: &[u8]) {
        self.send.send(encode_packet(to, 0, mode, payload).into()).unwrap();
    }

    async fn wait_linked(&self, want: &[u32]) {
        let start = Instant::now();
        while *self.linked.lock().unwrap() != want {
            assert!(start.elapsed() < Duration::from_secs(15), "links {:?}, wanted {want:?}", self.linked.lock().unwrap());
            sleep(Duration::from_millis(10)).await;
        }
    }

    async fn recv(&mut self) -> (u32, Vec<u8>) {
        let f = timeout(Duration::from_secs(10), self.got.recv()).await.expect("nothing arrived").unwrap();
        let (from, _, _, payload) = decode_packet(&f).unwrap();
        (from, payload.to_vec())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn reliable_packets_survive_links_coming_and_going() {
    let server = Arc::new(Mutex::new(Server::default()));
    let mut host = join(&server, 1, &[1, 2], true);
    let mut guest = join(&server, 2, &[1, 2], true);
    const N: u32 = 12_000;

    // Both sides send numbered packets of mixed sizes from before the first link is up until
    // after the last cut.
    let sender = |send: mpsc::UnboundedSender<Bytes>, to: u32| async move {
        for i in 0..N {
            let mut payload = i.to_le_bytes().to_vec();
            payload.resize(4 + (i as usize * 37) % 3000, 7);
            send.send(encode_packet(to, 0, TransferMode::Reliable, &payload).into()).unwrap();
            if i % 20 == 0 {
                sleep(Duration::from_millis(15)).await;
            }
        }
    };
    tokio::spawn(sender(host.send.clone(), 0));
    tokio::spawn(sender(guest.send.clone(), 1));
    let (cut1, cut2, linked) = (host.cut.clone(), guest.cut.clone(), host.linked.clone());
    let cutter = tokio::spawn(async move {
        let mut links = 0;
        for i in 0..4 {
            let start = Instant::now();
            while linked.lock().unwrap().is_empty() && start.elapsed() < Duration::from_secs(5) {
                sleep(Duration::from_millis(5)).await;
            }
            links += linked.lock().unwrap().len();
            sleep(Duration::from_millis(300)).await;
            let _ = if i % 2 == 0 { cut1.send(()) } else { cut2.send(()) };
            sleep(Duration::from_millis(200)).await;
        }
        links
    });
    let check = |p: &mut Player, from: u32| {
        let got = std::mem::replace(&mut p.got, mpsc::unbounded_channel().1);
        async move {
            let mut got = got;
            for want in 0..N {
                let f = timeout(Duration::from_secs(10), got.recv()).await.unwrap_or_else(|_| panic!("{want} never arrived")).unwrap();
                let (sender, _, _, payload) = decode_packet(&f).unwrap();
                assert_eq!(sender, from);
                assert_eq!(u32::from_le_bytes(payload[..4].try_into().unwrap()), want, "out of order from {from}");
                assert_eq!(payload.len(), 4 + (want as usize * 37) % 3000);
            }
        }
    };
    tokio::join!(check(&mut guest, 1), check(&mut host, 2));
    assert!(cutter.await.unwrap() >= 2, "the link should come back after a cut");
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_remote_player_goes_through_the_server() {
    let server = Arc::new(Mutex::new(Server::default()));
    let all = [1, 2, 3, 4];
    let host = join(&server, 1, &all, true);
    let mut lan2 = join(&server, 2, &all, true);
    let mut lan3 = join(&server, 3, &all, true);
    let mut remote = join(&server, 4, &all, false);
    host.wait_linked(&[2, 3]).await;
    lan2.wait_linked(&[1, 3]).await;
    lan3.wait_linked(&[1, 2]).await;

    let before = server.lock().unwrap().relayed;
    host.send(0, TransferMode::Reliable, b"to all");
    for p in [&mut lan2, &mut lan3, &mut remote] {
        assert_eq!(p.recv().await, (1, b"to all".to_vec()));
    }
    assert_eq!(server.lock().unwrap().relayed - before, 1, "one copy, for the remote player");

    lan2.send(3, TransferMode::Unreliable, b"near");
    assert_eq!(lan3.recv().await, (2, b"near".to_vec()));
    assert_eq!(server.lock().unwrap().relayed - before, 1, "nothing between LAN players");
    // Voice goes straight to LAN players too, but the server always gets a copy, to record.
    let mut voice = encode_packet(0, 0, TransferMode::Unreliable, b"hello");
    voice[5] = MODE_VOICE;
    host.send.send(voice.into()).unwrap();
    for p in [&mut lan2, &mut lan3, &mut remote] {
        assert_eq!(p.recv().await, (1, b"hello".to_vec()));
    }
    assert_eq!(server.lock().unwrap().relayed - before, 2);
    remote.send(2, TransferMode::Reliable, b"far");
    assert_eq!(lan2.recv().await, (4, b"far".to_vec()));
    sleep(LATENCY * 3).await;
    assert!(lan2.got.try_recv().is_err() && lan3.got.try_recv().is_err(), "nothing arrives twice");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_link_is_faster_and_carries_every_size() {
    let server = Arc::new(Mutex::new(Server::default()));
    let host = join(&server, 1, &[1, 2], true);
    let mut guest = join(&server, 2, &[1, 2], true);
    host.wait_linked(&[2]).await;
    guest.wait_linked(&[1]).await;
    sleep(LATENCY * 3).await;
    let start = Instant::now();
    host.send(2, TransferMode::Unreliable, b"quick");
    guest.recv().await;
    assert!(start.elapsed() < LATENCY, "took {:?}", start.elapsed());
    for (mode, len) in [(TransferMode::Unreliable, 20_000), (TransferMode::Reliable, MAX_PACKET), (TransferMode::UnreliableOrdered, 0)] {
        host.send(0, mode, &vec![5; len]);
        assert_eq!(guest.recv().await.1.len(), len);
    }
    // More than may wait for acknowledgement at once: the game is held back, nothing is lost.
    for _ in 0..40 {
        host.send(2, TransferMode::Reliable, &vec![1; MAX_PACKET]);
    }
    for _ in 0..40 {
        assert_eq!(guest.recv().await.1.len(), MAX_PACKET);
    }
    assert_eq!(server.lock().unwrap().relayed, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_member_with_the_wrong_certificate_gets_no_link() {
    let server = Arc::new(Mutex::new(Server { forge: true, ..Default::default() }));
    let host = join(&server, 1, &[1, 2], true);
    let mut guest = join(&server, 2, &[1, 2], true);
    sleep(Duration::from_secs(2)).await;
    assert!(host.linked.lock().unwrap().is_empty() && guest.linked.lock().unwrap().is_empty());
    host.send(2, TransferMode::Reliable, b"still works");
    assert_eq!(guest.recv().await, (1, b"still works".to_vec()));
    assert_eq!(server.lock().unwrap().relayed, 1);
}
