//! WebRTC data channels: the low-latency game transport.
//!
//! Browsers cannot send raw UDP, but a WebRTC data channel configured as
//! unordered with no retransmissions behaves like UDP: a lost packet never
//! delays the ones behind it (TCP/WebSocket stalls every later packet until
//! the lost one is resent). The game protocol is built for this: clients
//! resend unacknowledged input changes and the server resends every tick the
//! client has not confirmed, so loss costs no extra round trip.
//!
//! The WebSocket stays the signalling and fallback path: the client sends an
//! SDP offer over it, the server answers, and binary game frames switch to
//! the data channel once it opens (and back if it closes).
//!
//! All peers share one UDP port, driven by one task (the server is ICE-lite
//! with a single host candidate: the public address).

use crate::hub::ConnStats;
use futures_util::FutureExt;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use str0m::channel::ChannelId;
use str0m::change::SdpOffer;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, error, info};

/// Peers whose channel has not opened by then are dropped.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Grace period for transient ICE disconnects (brief Wi-Fi/NAT blips) before dropping the peer.
const DISCONNECT_GRACE: Duration = Duration::from_secs(8);
/// Largest datagram accepted.
const MAX_DATAGRAM: usize = 2048;
/// Datagrams and commands taken in one go before timers get their turn again.
const BATCH: usize = 256;
/// Remote addresses one peer is heard from: a browser uses a few. The ICE agent keeps each for good and searches
/// them all, so more are ignored.
const MAX_SOURCES: usize = 16;
/// Bytes a second, and at once, that one peer is sent: far more than a full 32-player match takes. Past it datagrams
/// are dropped, as a network would: whoever had them redirected to a third party gets no more than this.
const OUT_PER_SECOND: f64 = 1024.0 * 1024.0;

enum Cmd {
    Offer { conn_id: u64, sdp: String, stats: Arc<ConnStats>, inbound: mpsc::Sender<Vec<u8>>, reply: oneshot::Sender<Result<String, String>> },
    Send { conn_id: u64, data: Vec<u8> },
    Close { conn_id: u64 },
    #[cfg(test)]
    Panic,
}

/// Handle to the WebRTC task.
pub struct RtcHub {
    tx: mpsc::UnboundedSender<Cmd>,
}

impl RtcHub {
    /// Bind `bind` (UDP) and advertise `public` as the address browsers
    /// connect to.
    pub async fn start(bind: SocketAddr, public: SocketAddr) -> std::io::Result<RtcHub> {
        str0m::crypto::from_feature_flags().install_process_default();
        let socket = UdpSocket::bind(bind).await?;
        info!(%bind, %public, "WebRTC transport listening (UDP)");
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(run(socket, public, rx));
        Ok(RtcHub { tx })
    }

    /// Answer a client's offer. Data from the channel goes to `inbound`, and is
    /// dropped while that is full (the client resends what goes unconfirmed);
    /// `stats.udp` tells whether the channel is open.
    pub async fn offer(&self, conn_id: u64, sdp: String, stats: Arc<ConnStats>, inbound: mpsc::Sender<Vec<u8>>) -> Result<String, String> {
        let (reply, rx) = oneshot::channel();
        self.tx.send(Cmd::Offer { conn_id, sdp, stats, inbound, reply }).map_err(|_| "rtc stopped".to_string())?;
        rx.await.map_err(|_| "rtc stopped".to_string())?
    }

    pub fn send(&self, conn_id: u64, data: Vec<u8>) {
        let _ = self.tx.send(Cmd::Send { conn_id, data });
    }

    pub fn close(&self, conn_id: u64) {
        let _ = self.tx.send(Cmd::Close { conn_id });
    }
}

/// The bytes a peer may still be sent (see [`OUT_PER_SECOND`]).
struct Allowance {
    bytes: f64,
    at: Instant,
}

impl Allowance {
    fn new(now: Instant) -> Allowance {
        Allowance { bytes: OUT_PER_SECOND, at: now }
    }

    /// Takes `n` bytes at `now`; false, taking none, when fewer are left.
    fn spend(&mut self, n: usize, now: Instant) -> bool {
        self.bytes = (self.bytes + now.saturating_duration_since(self.at).as_secs_f64() * OUT_PER_SECOND).min(OUT_PER_SECOND);
        self.at = now;
        let fits = self.bytes >= n as f64;
        if fits {
            self.bytes -= n as f64;
        }
        fits
    }
}

struct Peer {
    conn_id: u64,
    rtc: Rtc,
    channel: Option<ChannelId>,
    stats: Arc<ConnStats>,
    inbound: mpsc::Sender<Vec<u8>>,
    created: Instant,
    disconnected_since: Option<Instant>,
    /// When the peer next needs a timeout input.
    timeout: Instant,
    /// The remote addresses it was heard from (see [`MAX_SOURCES`]).
    sources: Vec<SocketAddr>,
    allowance: Allowance,
}

impl Peer {
    /// Moves the peer's clock to `now` and flushes its output. Called after anything is put into the peer, and when
    /// its `timeout` is due; no other peer needs a look.
    fn drive(&mut self, socket: &UdpSocket, now: Instant) {
        if self.rtc.is_alive() && self.rtc.handle_input(Input::Timeout(now)).is_err() {
            self.rtc.disconnect();
        }
        while self.rtc.is_alive() {
            match self.rtc.poll_output() {
                Ok(Output::Timeout(t)) => return self.timeout = t,
                Ok(Output::Transmit(t)) => {
                    // UDP sends only fail when the kernel buffer is full: drop
                    // (the protocol tolerates loss), as past the allowance
                    if self.allowance.spend(t.contents.len(), now) {
                        let _ = socket.try_send_to(&t.contents, t.destination);
                    }
                }
                Ok(Output::Event(e)) => self.event(e),
                Err(e) => {
                    debug!(conn = self.conn_id, "rtc error: {e:?}");
                    self.rtc.disconnect();
                }
            }
        }
    }

    fn event(&mut self, e: Event) {
        match e {
            Event::ChannelOpen(id, _) => {
                self.channel = Some(id);
                self.stats.udp.store(true, Ordering::Relaxed);
                debug!(conn = self.conn_id, "data channel open");
            }
            Event::ChannelData(d) => {
                if d.binary && d.data.len() <= MAX_DATAGRAM {
                    let _ = self.inbound.try_send(d.data);
                }
            }
            Event::ChannelClose(id) => {
                if self.channel == Some(id) {
                    self.channel = None;
                    self.stats.udp.store(false, Ordering::Relaxed);
                }
            }
            Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                // Transient disconnect: pause UDP sending while ICE tries to recover instead of immediately destroying the peer.
                self.disconnected_since.get_or_insert_with(Instant::now);
                self.stats.udp.store(false, Ordering::Relaxed);
            }
            Event::IceConnectionStateChange(IceConnectionState::Connected | IceConnectionState::Completed) => {
                self.disconnected_since = None;
                if self.channel.is_some() {
                    self.stats.udp.store(true, Ordering::Relaxed);
                }
            }
            _ => {}
        }
    }

    fn send(&mut self, data: &[u8]) {
        if let Some(mut ch) = self.channel.and_then(|id| self.rtc.channel(id)) {
            let _ = ch.write(true, data);
        }
    }

    fn alive(&self, now: Instant) -> bool {
        self.rtc.is_alive()
            && (self.channel.is_some() || now.duration_since(self.created) < CONNECT_TIMEOUT)
            && self.disconnected_since.is_none_or(|t| now.duration_since(t) < DISCONNECT_GRACE)
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.stats.udp.store(false, Ordering::Relaxed);
    }
}

fn accept(public: SocketAddr, sdp: &str) -> Result<(Rtc, String), String> {
    let offer = SdpOffer::from_sdp_string(sdp).map_err(|e| format!("bad offer: {e}"))?;
    let mut rtc = Rtc::builder().set_ice_lite(true).build(Instant::now());
    let candidate = Candidate::host(public, "udp").map_err(|e| format!("bad candidate: {e}"))?;
    rtc.add_local_candidate(candidate);
    let answer = rtc.sdp_api().accept_offer(offer).map_err(|e| format!("offer rejected: {e}"))?;
    Ok((rtc, answer.to_sdp_string()))
}

/// The peers of the one UDP port.
struct Peers<'a> {
    socket: &'a UdpSocket,
    /// The advertised address, which str0m pairs packets with.
    public: SocketAddr,
    peers: HashMap<u64, Peer>,
    /// The peer each remote address last reached, so a datagram is not offered to every peer.
    sources: HashMap<SocketAddr, u64>,
}

impl Peers<'_> {
    fn receive(&mut self, source: SocketAddr, datagram: &[u8]) {
        let Ok(contents) = datagram.try_into() else { return };
        let now = Instant::now();
        // str0m pairs packets with the local candidate by destination; the socket may be bound to 0.0.0.0 or sit
        // behind NAT, so name the advertised address
        let input = Input::Receive(now, Receive { proto: Protocol::Udp, source, destination: self.public, contents });
        let known = self.sources.get(&source).copied().filter(|id| self.peers.get(id).is_some_and(|p| p.rtc.accepts(&input)));
        let found = known.or_else(|| self.peers.values().find(|p| p.rtc.accepts(&input)).map(|p| p.conn_id));
        let Some(p) = found.and_then(|id| self.peers.get_mut(&id)) else { return };
        if !p.sources.contains(&source) {
            if p.sources.len() == MAX_SOURCES {
                return;
            }
            p.sources.push(source);
        }
        self.sources.insert(source, p.conn_id);
        if let Err(e) = p.rtc.handle_input(input) {
            debug!(conn = p.conn_id, "rtc input: {e:?}");
            p.rtc.disconnect();
        }
        p.drive(self.socket, now);
    }

    /// Drops the peer of `conn_id`, and what led datagrams to it.
    fn forget(&mut self, conn_id: u64) {
        if self.peers.remove(&conn_id).is_some() {
            self.sources.retain(|_, id| *id != conn_id);
        }
    }

    fn command(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Offer { conn_id, sdp, stats, inbound, reply } => {
                self.forget(conn_id);
                let now = Instant::now();
                let r = accept(self.public, &sdp).map(|(rtc, answer)| {
                    let peer = Peer {
                        conn_id,
                        rtc,
                        channel: None,
                        stats,
                        inbound,
                        created: now,
                        disconnected_since: None,
                        timeout: now,
                        sources: Vec::new(),
                        allowance: Allowance::new(now),
                    };
                    self.peers.insert(conn_id, peer);
                    answer
                });
                let _ = reply.send(r);
            }
            Cmd::Send { conn_id, data } => {
                if let Some(p) = self.peers.get_mut(&conn_id) {
                    p.send(&data);
                    p.drive(self.socket, Instant::now());
                }
            }
            Cmd::Close { conn_id } => self.forget(conn_id),
            #[cfg(test)]
            Cmd::Panic => panic!("the test asked for it"),
        }
    }

    /// Drives the peers whose timers are due, drops the dead ones and says when to look again.
    fn tick(&mut self) -> Instant {
        let now = Instant::now();
        let mut wake = now + Duration::from_millis(500);
        for p in self.peers.values_mut() {
            if p.timeout <= now {
                p.drive(self.socket, now);
            }
            wake = wake.min(p.timeout);
        }
        let before = self.peers.len();
        self.peers.retain(|_, p| p.alive(now));
        if self.peers.len() != before {
            self.sources.retain(|_, id| self.peers.contains_key(id));
        }
        wake
    }
}

async fn run(socket: UdpSocket, public: SocketAddr, mut rx: mpsc::UnboundedReceiver<Cmd>) {
    // a panic takes the peers with it, which puts their players back on the WebSocket until they offer again
    while AssertUnwindSafe(serve(&socket, public, &mut rx)).catch_unwind().await.is_err() {
        error!("the WebRTC task panicked: starting it again");
    }
}

/// Drives the peers until the server drops the [`RtcHub`].
async fn serve(socket: &UdpSocket, public: SocketAddr, rx: &mut mpsc::UnboundedReceiver<Cmd>) {
    let mut peers = Peers { socket, public, peers: HashMap::new(), sources: HashMap::new() };
    let mut buf = vec![0u8; MAX_DATAGRAM];
    loop {
        let wake = peers.tick();
        tokio::select! {
            r = peers.socket.recv_from(&mut buf) => {
                if let Ok((n, source)) = r {
                    peers.receive(source, &buf[..n]);
                }
            }
            c = rx.recv() => match c {
                None => return,
                Some(c) => peers.command(c),
            },
            _ = tokio::time::sleep_until(wake.into()) => {}
        }
        // take what else is ready before looking at the timers again
        for _ in 0..BATCH {
            let Ok((n, source)) = peers.socket.try_recv_from(&mut buf) else { break };
            peers.receive(source, &buf[..n]);
        }
        for _ in 0..BATCH {
            let Ok(c) = rx.try_recv() else { break };
            peers.command(c);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use str0m::change::{SdpAnswer, SdpPendingOffer};

    const PUBLIC: &str = "127.0.0.1:3478";

    /// A browser's side of a new connection: the peer that waits for the answer, and its offer.
    fn offering() -> (Rtc, SdpPendingOffer, String) {
        str0m::crypto::from_feature_flags().install_process_default();
        let mut client = Rtc::builder().build(Instant::now());
        client.add_local_candidate(Candidate::host("127.0.0.1:50000".parse().unwrap(), "udp").unwrap());
        let mut change = client.sdp_api();
        change.add_channel("game".into());
        let (offer, pending) = change.apply().unwrap();
        (client, pending, offer.to_sdp_string())
    }

    /// The first datagram the client sends once it has the answer: a STUN request under the server's credentials.
    fn binding_request(client: &mut Rtc) -> Vec<u8> {
        let mut now = Instant::now();
        for _ in 0..1000 {
            match client.poll_output().unwrap() {
                Output::Transmit(t) => return t.contents.to_vec(),
                Output::Timeout(t) => {
                    now = t.max(now + Duration::from_millis(1));
                    client.handle_input(Input::Timeout(now)).unwrap();
                }
                Output::Event(_) => {}
            }
        }
        panic!("the client sent nothing");
    }

    #[tokio::test]
    async fn one_peer_is_heard_from_a_few_addresses_only() {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let mut peers = Peers { socket: &socket, public: PUBLIC.parse().unwrap(), peers: HashMap::new(), sources: HashMap::new() };
        let (mut client, pending, sdp) = offering();
        let (inbound, _rx) = mpsc::channel(1);
        let (reply, mut answer) = oneshot::channel();
        peers.command(Cmd::Offer { conn_id: 1, sdp: sdp.clone(), stats: Arc::default(), inbound: inbound.clone(), reply });
        let answer = SdpAnswer::from_sdp_string(&answer.try_recv().unwrap().unwrap()).unwrap();
        client.sdp_api().accept_answer(pending, answer).unwrap();
        let request = binding_request(&mut client);
        for port in 20000..21000 {
            peers.receive(SocketAddr::from(([127, 0, 0, 1], port)), &request);
        }
        assert_eq!(peers.sources.len(), MAX_SOURCES);
        // the next offer of the connection starts afresh
        let (reply, _answer) = oneshot::channel();
        peers.command(Cmd::Offer { conn_id: 1, sdp, stats: Arc::default(), inbound, reply });
        assert!(peers.sources.is_empty());
    }

    #[test]
    fn what_goes_to_one_peer_is_held_to_a_rate() {
        let t0 = Instant::now();
        let mut allowance = Allowance::new(t0);
        assert!(allowance.spend(1024 * 1024, t0));
        assert!(!allowance.spend(1, t0));
        let later = t0 + Duration::from_millis(100);
        assert!(allowance.spend(100 * 1024, later));
        assert!(!allowance.spend(10 * 1024, later));
    }

    #[tokio::test]
    async fn a_task_that_panics_starts_again() {
        let hub = RtcHub::start("127.0.0.1:0".parse().unwrap(), PUBLIC.parse().unwrap()).await.unwrap();
        assert!(hub.tx.send(Cmd::Panic).is_ok());
        let (_client, _pending, sdp) = offering();
        let (inbound, _rx) = mpsc::channel(1);
        let answer = hub.offer(1, sdp, Arc::default(), inbound).await;
        assert!(answer.is_ok(), "{answer:?}");
    }
}
