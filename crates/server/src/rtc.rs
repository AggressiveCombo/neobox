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
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use str0m::channel::ChannelId;
use str0m::change::SdpOffer;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, info};

/// Peers whose channel has not opened by then are dropped.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Grace period for transient ICE disconnects (brief Wi-Fi/NAT blips) before dropping the peer.
const DISCONNECT_GRACE: Duration = Duration::from_secs(8);
/// Largest datagram accepted.
const MAX_DATAGRAM: usize = 2048;
/// Datagrams and commands taken in one go before timers get their turn again.
const BATCH: usize = 256;

enum Cmd {
    Offer { conn_id: u64, sdp: String, stats: Arc<ConnStats>, inbound: mpsc::UnboundedSender<Vec<u8>>, reply: oneshot::Sender<Result<String, String>> },
    Send { conn_id: u64, data: Vec<u8> },
    Close { conn_id: u64 },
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

    /// Answer a client's offer. Data from the channel goes to `inbound`;
    /// `stats.udp` tells whether the channel is open.
    pub async fn offer(&self, conn_id: u64, sdp: String, stats: Arc<ConnStats>, inbound: mpsc::UnboundedSender<Vec<u8>>) -> Result<String, String> {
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

struct Peer {
    conn_id: u64,
    rtc: Rtc,
    channel: Option<ChannelId>,
    stats: Arc<ConnStats>,
    inbound: mpsc::UnboundedSender<Vec<u8>>,
    created: Instant,
    disconnected_since: Option<Instant>,
    /// When the peer next needs a timeout input.
    timeout: Instant,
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
                    // (the protocol tolerates loss)
                    let _ = socket.try_send_to(&t.contents, t.destination);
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
                    let _ = self.inbound.send(d.data);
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
struct Peers {
    socket: UdpSocket,
    /// The advertised address, which str0m pairs packets with.
    public: SocketAddr,
    peers: HashMap<u64, Peer>,
    /// The peer each remote address last reached, so a datagram is not offered to every peer.
    sources: HashMap<SocketAddr, u64>,
}

impl Peers {
    fn receive(&mut self, source: SocketAddr, datagram: &[u8]) {
        let Ok(contents) = datagram.try_into() else { return };
        let now = Instant::now();
        // str0m pairs packets with the local candidate by destination; the socket may be bound to 0.0.0.0 or sit
        // behind NAT, so name the advertised address
        let input = Input::Receive(now, Receive { proto: Protocol::Udp, source, destination: self.public, contents });
        let known = self.sources.get(&source).copied().filter(|id| self.peers.get(id).is_some_and(|p| p.rtc.accepts(&input)));
        let found = known.or_else(|| self.peers.values().find(|p| p.rtc.accepts(&input)).map(|p| p.conn_id));
        let Some(p) = found.and_then(|id| self.peers.get_mut(&id)) else { return };
        self.sources.insert(source, p.conn_id);
        if let Err(e) = p.rtc.handle_input(input) {
            debug!(conn = p.conn_id, "rtc input: {e:?}");
            p.rtc.disconnect();
        }
        p.drive(&self.socket, now);
    }

    fn command(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Offer { conn_id, sdp, stats, inbound, reply } => {
                self.peers.remove(&conn_id);
                let now = Instant::now();
                let r = accept(self.public, &sdp).map(|(rtc, answer)| {
                    let peer = Peer { conn_id, rtc, channel: None, stats, inbound, created: now, disconnected_since: None, timeout: now };
                    self.peers.insert(conn_id, peer);
                    answer
                });
                let _ = reply.send(r);
            }
            Cmd::Send { conn_id, data } => {
                if let Some(p) = self.peers.get_mut(&conn_id) {
                    p.send(&data);
                    p.drive(&self.socket, Instant::now());
                }
            }
            Cmd::Close { conn_id } => {
                self.peers.remove(&conn_id);
                self.sources.retain(|_, id| *id != conn_id);
            }
        }
    }

    /// Drives the peers whose timers are due, drops the dead ones and says when to look again.
    fn tick(&mut self) -> Instant {
        let now = Instant::now();
        let mut wake = now + Duration::from_millis(500);
        for p in self.peers.values_mut() {
            if p.timeout <= now {
                p.drive(&self.socket, now);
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
