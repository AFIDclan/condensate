//! The app's LAN endpoint: finds this PC's addresses, and makes and accepts links.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use condensate_core::play::MAX_LAN_ADDRS;
use futures::stream::{FuturesUnordered, StreamExt};
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{ClientConfig, Connection, Endpoint, EndpointConfig, RecvStream, SendStream, ServerConfig, TransportConfig};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{DigitallySignedStruct, DistinguishedName, SignatureScheme};
use tokio::sync::mpsc;

use crate::router::LinkEvent;

/// How long to keep trying to reach a member.
pub(crate) const ATTEMPT: Duration = Duration::from_secs(5);
/// A link that hears nothing for this long is dead, and its traffic goes back to the server.
const IDLE: Duration = Duration::from_secs(3);
const KEEP_ALIVE: Duration = Duration::from_millis(700);

/// A connected link, before a router starts using it.
pub(crate) struct NewLink {
    pub id: u64,
    pub conn: Connection,
    pub send: SendStream,
    pub recv: RecvStream,
}

pub struct LanNode {
    endpoint: Endpoint,
    /// The endpoint's socket, for opening this PC's firewall towards a member (see [`Self::punch`]).
    socket: UdpSocket,
    port: u16,
    cert: String,
    client: ClientConfig,
    /// Overrides this PC's own addresses (tests).
    fixed: Option<Vec<IpAddr>>,
    /// (lobby, member id) -> the router playing as that member.
    routers: Mutex<HashMap<(String, u32), mpsc::Sender<LinkEvent>>>,
}

impl LanNode {
    /// Open the endpoint. Must run inside a tokio runtime.
    pub fn start() -> Result<Arc<Self>> {
        Self::start_on(None)
    }

    /// Like [`Self::start`], offering these addresses instead of looking up this PC's.
    pub fn start_on(fixed: Option<Vec<IpAddr>>) -> Result<Arc<Self>> {
        // A new certificate each run; the server tells members which one to expect.
        let made = rcgen::generate_simple_self_signed(vec!["condensate".to_string()])?;
        let cert = made.cert.der().clone();
        let key = made.key_pair.serialize_der();
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let any = Arc::new(AnyCert(provider.clone()));
        let key_der = || PrivateKeyDer::Pkcs8(key.clone().into());
        let versions = &[&rustls::version::TLS13];

        let server_tls = rustls::ServerConfig::builder_with_provider(provider.clone())
            .with_protocol_versions(versions)?
            .with_client_cert_verifier(any.clone())
            .with_single_cert(vec![cert.clone()], key_der())?;
        let client_tls = rustls::ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(versions)?
            .dangerous()
            .with_custom_certificate_verifier(any)
            .with_client_auth_cert(vec![cert.clone()], key_der())?;

        let mut transport = TransportConfig::default();
        transport
            .max_idle_timeout(Some(IDLE.try_into()?))
            .keep_alive_interval(Some(KEEP_ALIVE))
            // Retry the handshake quickly: the first packets may arrive before the other PC's
            // firewall is open.
            .initial_rtt(Duration::from_millis(30))
            .max_concurrent_bidi_streams(1u8.into())
            .max_concurrent_uni_streams(0u8.into());
        let transport = Arc::new(transport);
        let mut server = ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(server_tls)?));
        server.transport_config(transport.clone()).max_incoming(256);
        let mut client = ClientConfig::new(Arc::new(QuicClientConfig::try_from(client_tls)?));
        client.transport_config(transport);

        let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).context("opening a UDP port")?;
        let port = socket.local_addr()?.port();
        let endpoint = Endpoint::new(EndpointConfig::default(), Some(server), socket.try_clone()?, Arc::new(quinn::TokioRuntime))?;
        let node = Arc::new(Self {
            endpoint: endpoint.clone(),
            socket,
            port,
            cert: fingerprint(&cert),
            client,
            fixed,
            routers: Mutex::default(),
        });
        let weak = Arc::downgrade(&node);
        tokio::spawn(async move {
            while let Some(incoming) = endpoint.accept().await {
                let Some(node) = weak.upgrade() else { return };
                tokio::spawn(async move {
                    let _ = tokio::time::timeout(ATTEMPT * 2, node.accept(incoming)).await;
                });
            }
        });
        Ok(node)
    }

    /// Hex BLAKE3 of this node's certificate.
    pub fn cert(&self) -> &str {
        &self.cert
    }

    /// Where members on the same LAN can reach this node, best first.
    pub fn addrs(&self) -> Vec<String> {
        let ips = self.fixed.clone().unwrap_or_else(local_ips);
        ips.into_iter().map(|ip| SocketAddr::new(ip, self.port).to_string()).collect()
    }

    pub(crate) fn register(&self, lobby: &str, member: u32, events: mpsc::Sender<LinkEvent>) {
        self.routers.lock().unwrap().insert((lobby.into(), member), events);
    }

    pub(crate) fn unregister(&self, lobby: &str, member: u32) {
        self.routers.lock().unwrap().remove(&(lobby.to_string(), member));
    }

    /// Connect to a member: try every address at once, and use the first that answers with the
    /// right certificate.
    pub(crate) async fn dial(&self, addrs: Vec<SocketAddr>, cert: String, lobby: String, me: u32, member: u32) -> Result<NewLink> {
        let mut tries: FuturesUnordered<_> = addrs
            .into_iter()
            .filter_map(|addr| self.endpoint.connect_with(self.client.clone(), addr, "condensate").ok())
            .collect();
        let conn = loop {
            match tries.next().await {
                Some(Ok(conn)) if peer_cert(&conn).as_deref() == Some(&*cert) => break conn,
                Some(_) => {}
                None => bail!("no address answered"),
            }
        };
        drop(tries);
        let id = rand::random();
        let (mut send, mut recv) = conn.open_bi().await?;
        send.write_all(&hello(id, me, member, &lobby)).await?;
        // The other side answers once it's ready to use the link.
        let mut ok = [0u8; 1];
        recv.read_exact(&mut ok).await?;
        Ok(NewLink { id, conn, send, recv })
    }

    /// Send a few stray packets towards a member that is about to connect. This PC's firewall
    /// then lets their packets in as replies; the member's endpoint ignores them.
    pub(crate) async fn punch(&self, addrs: Vec<SocketAddr>) {
        let until = tokio::time::Instant::now() + ATTEMPT;
        while tokio::time::Instant::now() < until {
            for addr in &addrs {
                let _ = self.socket.send_to(&[0], addr);
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }

    /// Hand an incoming connection to the router it's for.
    async fn accept(&self, incoming: quinn::Incoming) -> Result<()> {
        let conn = incoming.await?;
        let cert = peer_cert(&conn).context("no certificate")?;
        let (send, mut recv) = conn.accept_bi().await?;
        let mut head = [0u8; HELLO];
        recv.read_exact(&mut head).await?;
        let mut lobby = vec![0u8; head[16] as usize];
        recv.read_exact(&mut lobby).await?;
        let lobby = String::from_utf8(lobby)?;
        let id = u64::from_le_bytes(head[0..8].try_into()?);
        let from = u32::from_le_bytes(head[8..12].try_into()?);
        let to = u32::from_le_bytes(head[12..16].try_into()?);
        let router = self.routers.lock().unwrap().get(&(lobby, to)).cloned().context("not in that lobby")?;
        let link = NewLink { id, conn, send, recv };
        let _ = router.send(LinkEvent::Accepted { member: from, cert, link }).await;
        Ok(())
    }
}

/// Link id, from, to, length of the lobby id (which follows).
const HELLO: usize = 8 + 4 + 4 + 1;

fn hello(id: u64, from: u32, to: u32, lobby: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(HELLO + lobby.len());
    out.extend_from_slice(&id.to_le_bytes());
    out.extend_from_slice(&from.to_le_bytes());
    out.extend_from_slice(&to.to_le_bytes());
    out.push(lobby.len() as u8);
    out.extend_from_slice(lobby.as_bytes());
    out
}

/// This PC's IPv4 addresses on local networks. Leaves out loopback, unconfigured adapters, and
/// VPN addresses like Tailscale's (100.64.0.0/10, or alone in their subnet), which aren't LANs.
fn local_ips() -> Vec<IpAddr> {
    let mut ips: Vec<Ipv4Addr> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|i| match i.addr {
            if_addrs::IfAddr::V4(a) if u32::from(a.netmask) < u32::MAX - 1 => Some(a.ip),
            _ => None,
        })
        .filter(|ip| is_lan(*ip))
        .collect();
    // 172.16.0.0/12 is mostly Docker, WSL and Hyper-V: try it last.
    ips.sort_by_key(|ip| ip.octets()[0] == 172);
    ips.dedup();
    ips.truncate(MAX_LAN_ADDRS);
    ips.into_iter().map(IpAddr::V4).collect()
}

fn is_lan(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    let carrier_nat = a == 100 && (64..128).contains(&b);
    !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() && !carrier_nat
}

fn fingerprint(cert: &CertificateDer<'_>) -> String {
    blake3::hash(cert.as_ref()).to_hex().to_string()
}

fn peer_cert(conn: &Connection) -> Option<String> {
    let certs = conn.peer_identity()?.downcast::<Vec<CertificateDer<'static>>>().ok()?;
    ensure_one(&certs).ok().map(fingerprint)
}

fn ensure_one<'a>(certs: &'a [CertificateDer<'static>]) -> Result<&'a CertificateDer<'static>> {
    ensure!(certs.len() == 1, "expected one certificate");
    Ok(&certs[0])
}

/// Accepts any certificate, checking only that the other side holds its key. Who it belongs to is
/// checked right after the handshake, against the fingerprint the server gave (`peer_cert`).
#[derive(Debug)]
struct AnyCert(Arc<CryptoProvider>);

impl AnyCert {
    fn check(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
}

impl ServerCertVerifier for AnyCert {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("QUIC uses TLS 1.3".into()))
    }

    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.check(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

impl ClientCertVerifier for AnyCert {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(&self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: UnixTime) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("QUIC uses TLS 1.3".into()))
    }

    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.check(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_only_lan_addresses() {
        for ip in ["192.168.1.20", "10.0.0.5", "172.16.3.4", "100.10.0.1"] {
            assert!(is_lan(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["127.0.0.1", "169.254.10.2", "100.73.140.49", "0.0.0.0"] {
            assert!(!is_lan(ip.parse().unwrap()), "{ip}");
        }
    }
}
