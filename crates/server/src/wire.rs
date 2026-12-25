//! The game socket under the WebSocket library.
//!
//! The library keeps a read buffer as large as the largest frame a socket ever sent for as long as the socket lives,
//! collects a fragmented message with no deadline, and bounds neither across sockets. So the upgrade is answered here and
//! the library reads through [`Frames`]: every large data frame reaches it in small pieces, and what unfinished messages
//! hold comes out of one budget for the server.

use crate::api::{Held, Shares};
use crate::hub::{close, Close};
use axum::body::Body;
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::{header, HeaderName, Method, StatusCode};
use axum::response::Response;
use hyper::upgrade::{OnUpgrade, Upgraded};
use hyper_util::rt::TokioIo;
use neobox_store::limit_key;
use std::io;
use std::net::IpAddr;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, BufReader, ReadBuf};
use tokio::time::Sleep;
use tokio_tungstenite::tungstenite::{self, handshake::derive_accept_key, protocol::Role, protocol::WebSocketConfig};
use tokio_tungstenite::WebSocketStream;

/// Payload of the largest frame the library is given to read or asked to send, and its read buffer: what a socket keeps
/// after a large message is about twice this.
pub const PIECE: usize = 16 * 1024;
// a piece's length takes two bytes, and a multiple of four keeps the mask in step from one piece to the next
const _: () = assert!(PIECE <= u16::MAX as usize && PIECE % 4 == 0);
/// An unfinished message up to this size counts against no budget: no message without a map is longer.
const FREE: usize = crate::conn::MAX_PLAIN_TEXT;
/// Bytes of unfinished messages past [`FREE`], 128 MiB on all sockets together and 8 MiB on those of one address.
static UNFINISHED: Shares = Shares::new(128 << 20, 8 << 20);
/// Longest a message past [`FREE`] may take to arrive.
const MESSAGE_TIME: Duration = Duration::from_secs(if cfg!(test) { 5 } else { 60 });
/// The longest frame header: two bytes, an eight-byte length and the mask.
const MAX_HEAD: usize = 14;

/// An open game socket.
pub type Socket = WebSocketStream<Frames<BufReader<TokioIo<Upgraded>>>>;

fn config(max_message: usize) -> WebSocketConfig {
    WebSocketConfig::default().read_buffer_size(PIECE).max_message_size(Some(max_message)).max_frame_size(Some(PIECE))
}

/// A request to open the game socket, checked and ready to be answered.
pub struct Upgrade {
    accept: String,
    upgrade: OnUpgrade,
}

impl<S: Send + Sync> FromRequestParts<S> for Upgrade {
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Upgrade, StatusCode> {
        let says = |name: HeaderName, token: &str| {
            let values = parts.headers.get_all(name).iter().filter_map(|v| v.to_str().ok());
            values.flat_map(|v| v.split(',')).any(|t| t.trim().eq_ignore_ascii_case(token))
        };
        let websocket = parts.method == Method::GET
            && says(header::CONNECTION, "upgrade")
            && says(header::UPGRADE, "websocket")
            && says(header::SEC_WEBSOCKET_VERSION, "13");
        let key = parts.headers.get(header::SEC_WEBSOCKET_KEY).filter(|_| websocket).ok_or(StatusCode::BAD_REQUEST)?;
        let accept = derive_accept_key(key.as_bytes());
        let upgrade = parts.extensions.remove::<OnUpgrade>().ok_or(StatusCode::UPGRADE_REQUIRED)?;
        Ok(Upgrade { accept, upgrade })
    }
}

impl Upgrade {
    /// Answers the request, and runs `serve` on the socket from `ip` once it is open. Its messages are at most
    /// `max_message` bytes.
    pub fn on_upgrade<F>(self, ip: IpAddr, max_message: usize, serve: impl FnOnce(Socket) -> F + Send + 'static) -> Response
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let Upgrade { accept, upgrade } = self;
        let ip = limit_key(ip);
        tokio::spawn(async move {
            // gone before it read the answer
            let Ok(upgraded) = upgrade.await else { return };
            let io = Frames::new(BufReader::with_capacity(4 * 1024, TokioIo::new(upgraded)), ip, max_message);
            serve(WebSocketStream::from_raw_socket(io, Role::Server, Some(config(max_message))).await).await;
        });
        Response::builder()
            .status(StatusCode::SWITCHING_PROTOCOLS)
            .header(header::CONNECTION, "upgrade")
            .header(header::UPGRADE, "websocket")
            .header(header::SEC_WEBSOCKET_ACCEPT, accept)
            .body(Body::empty())
            .expect("the headers are valid")
    }
}

/// Why [`Frames`] gave up on a socket: how to close it.
#[derive(Debug)]
struct Refused(Close);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0.reason)
    }
}

impl std::error::Error for Refused {}

fn refused(close: Close) -> io::Error {
    io::Error::other(Refused(close))
}

/// How a socket whose read failed with `e` is closed; `None` when it is gone or broke the protocol.
pub fn close_for(e: &tungstenite::Error) -> Option<Close> {
    match e {
        tungstenite::Error::Capacity(_) => Some(close::TOO_BIG),
        tungstenite::Error::Io(e) => e.get_ref()?.downcast_ref::<Refused>().map(|r| r.0),
        _ => None,
    }
}

#[derive(Clone, Copy)]
enum Step {
    /// `got` bytes of the next header are in `head`.
    Head { got: usize },
    /// `head[at..len]` goes to the library next, then `piece` bytes of payload.
    Send { at: usize, len: usize, piece: usize },
    /// Payload of the current piece still to pass.
    Payload { left: usize },
}

/// The socket as the library reads it: the same messages, their data frames cut to [`PIECE`]. Writes pass as they are.
pub struct Frames<S> {
    inner: S,
    /// The address the held bytes count against.
    ip: IpAddr,
    max_message: usize,
    /// The header being read from the socket, then the one the library gets.
    head: [u8; MAX_HEAD],
    step: Step,
    /// The frame being passed on: payload after the current piece, its mask, whether it carries data and whether it ends
    /// its message.
    rest: usize,
    mask: Option<[u8; 4]>,
    data: bool,
    fin: bool,
    /// Payload bytes of the unfinished message so far, what is taken from the budget for them, and when it must be done.
    held: usize,
    charge: Option<Held<'static>>,
    deadline: Option<Pin<Box<Sleep>>>,
}

/// Bytes of the header that begins `head`, as far as what is read so far says.
fn head_len(head: &[u8]) -> usize {
    let Some(&second) = head.get(1) else { return 2 };
    let length = match second & 0x7f {
        126 => 2,
        127 => 8,
        _ => 0,
    };
    2 + length + if second & 0x80 != 0 { 4 } else { 0 }
}

/// Writes the header of a piece of `len` bytes (at most [`PIECE`]) into `head`; returns its length.
fn write_head(head: &mut [u8; MAX_HEAD], first: u8, len: usize, mask: Option<[u8; 4]>) -> usize {
    let masked = if mask.is_some() { 0x80 } else { 0 };
    head[0] = first;
    let mut at = 2;
    if len < 126 {
        head[1] = masked | len as u8;
    } else {
        head[1] = masked | 126;
        head[2..4].copy_from_slice(&(len as u16).to_be_bytes());
        at = 4;
    }
    if let Some(mask) = mask {
        head[at..at + 4].copy_from_slice(&mask);
        at += 4;
    }
    at
}

/// What a read that cannot go on answers: what it copied already, else the socket's own answer.
fn progress(copied: bool, inner: Poll<io::Result<()>>) -> Poll<io::Result<()>> {
    match inner {
        Poll::Pending if copied => Poll::Ready(Ok(())),
        other => other,
    }
}

impl<S: AsyncRead + Unpin> Frames<S> {
    fn new(inner: S, ip: IpAddr, max_message: usize) -> Frames<S> {
        let (head, step) = ([0; MAX_HEAD], Step::Head { got: 0 });
        let (rest, mask, data, fin) = (0, None, false, false);
        Frames { inner, ip, max_message, head, step, rest, mask, data, fin, held: 0, charge: None, deadline: None }
    }

    /// The client's header of `len` bytes is complete: it goes on as it is, or a large data frame starts in pieces.
    fn begin_frame(&mut self, len: usize) -> io::Result<()> {
        let head = &self.head;
        let payload = match head[1] & 0x7f {
            126 => u64::from(u16::from_be_bytes([head[2], head[3]])),
            127 => u64::from_be_bytes(head[2..10].try_into().expect("eight bytes")),
            n => u64::from(n),
        };
        let first = head[0];
        let opcode = first & 0x0f;
        self.rest = 0;
        self.data = opcode < 8;
        // a control frame this long is refused by the library from its header
        let (mut head_len, mut piece) = (len, payload as usize);
        if self.data {
            // what is held is released only by a message's last frame: the library refuses a new message inside an
            // unfinished one only when its frame is in, and holds the old one until then
            if payload > (self.max_message - self.held) as u64 {
                return Err(refused(close::TOO_BIG));
            }
            self.fin = first & 0x80 != 0;
            if piece > PIECE {
                self.rest = piece - PIECE;
                piece = PIECE;
                self.mask = (self.head[1] & 0x80 != 0).then(|| self.head[len - 4..len].try_into().expect("four bytes"));
                head_len = write_head(&mut self.head, first & 0x7f, piece, self.mask);
            }
        }
        self.step = Step::Send { at: 0, len: head_len, piece };
        Ok(())
    }

    /// The current piece has passed: on to the next piece of the same frame, or the next header.
    fn end_piece(&mut self) {
        if self.rest > 0 {
            let piece = self.rest.min(PIECE);
            self.rest -= piece;
            // a continuation, the last of the message if the client's frame was
            let first = if self.rest == 0 && self.fin { 0x80 } else { 0 };
            let len = write_head(&mut self.head, first, piece, self.mask);
            self.step = Step::Send { at: 0, len, piece };
        } else {
            if self.data && self.fin {
                self.release();
            }
            self.step = Step::Head { got: 0 };
        }
    }

    /// Counts `n` more bytes of the unfinished message, taking them from the budget once past [`FREE`].
    fn hold(&mut self, n: usize) -> io::Result<()> {
        self.held += n;
        if self.held <= FREE {
            return Ok(());
        }
        match &mut self.charge {
            Some(charge) => {
                if !charge.grow(n as u32) {
                    return Err(refused(close::BUSY));
                }
            }
            None => {
                self.charge = Some(UNFINISHED.take(self.ip, self.held as u32).ok_or_else(|| refused(close::BUSY))?);
                self.deadline = Some(Box::pin(tokio::time::sleep(MESSAGE_TIME)));
            }
        }
        Ok(())
    }

    /// The unfinished message is complete: nothing is held for it.
    fn release(&mut self) {
        self.held = 0;
        self.charge = None;
        self.deadline = None;
    }

    /// Copies the socket into `out`, headers rewritten, until `out` is full or the socket has no more for now.
    fn copy(&mut self, cx: &mut Context<'_>, out: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let start = out.filled().len();
        loop {
            if let Step::Payload { left: 0 } = self.step {
                self.end_piece();
                continue;
            }
            if out.remaining() == 0 {
                return Poll::Ready(Ok(()));
            }
            match self.step {
                Step::Send { at, len, piece } => {
                    let n = (len - at).min(out.remaining());
                    out.put_slice(&self.head[at..at + n]);
                    self.step = if at + n == len { Step::Payload { left: piece } } else { Step::Send { at: at + n, len, piece } };
                }
                Step::Head { got } => {
                    let need = head_len(&self.head[..got]);
                    let mut part = ReadBuf::new(&mut self.head[got..need]);
                    match Pin::new(&mut self.inner).poll_read(cx, &mut part) {
                        Poll::Ready(Ok(())) => {}
                        other => return progress(out.filled().len() > start, other),
                    }
                    let got = got + part.filled().len();
                    // the socket ended
                    if part.filled().is_empty() {
                        return Poll::Ready(Ok(()));
                    }
                    self.step = Step::Head { got };
                    if got == head_len(&self.head[..got]) {
                        self.begin_frame(got)?;
                    }
                }
                Step::Payload { left } => {
                    let mut part = ReadBuf::new(out.initialize_unfilled_to(left.min(out.remaining())));
                    match Pin::new(&mut self.inner).poll_read(cx, &mut part) {
                        Poll::Ready(Ok(())) => {}
                        other => return progress(out.filled().len() > start, other),
                    }
                    let n = part.filled().len();
                    if n == 0 {
                        return Poll::Ready(Ok(()));
                    }
                    out.advance(n);
                    self.step = Step::Payload { left: left - n };
                    if self.data {
                        self.hold(n)?;
                    }
                }
            }
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Frames<S> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, out: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let read = this.copy(cx, out);
        // polled with every read, so the task wakes at the deadline even when nothing more arrives
        if let Some(deadline) = &mut this.deadline {
            if deadline.as_mut().poll(cx).is_ready() {
                return Poll::Ready(Err(refused(close::SILENT)));
            }
        }
        read
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Frames<S> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::protocol::frame::coding::{Data, OpCode};
    use tokio_tungstenite::tungstenite::protocol::frame::Frame;
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

    type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    /// The largest message of the server's sockets in these tests.
    const MAX: usize = 3 << 20;

    async fn pair() -> (WebSocketStream<DuplexStream>, WebSocketStream<Frames<DuplexStream>>) {
        let (client, server) = tokio::io::duplex(64 * 1024);
        let server = Frames::new(server, "192.0.2.77".parse().unwrap(), MAX);
        (
            WebSocketStream::from_raw_socket(client, Role::Client, None).await,
            WebSocketStream::from_raw_socket(server, Role::Server, Some(config(MAX))).await,
        )
    }

    fn fragment(data: impl Into<tungstenite::Bytes>, kind: Data, last: bool) -> Message {
        Message::Frame(Frame::message(data, OpCode::Data(kind), last))
    }

    #[tokio::test]
    async fn messages_arrive_whole_however_large_their_frames() {
        let (mut client, mut server) = pair().await;
        // characters of two, three and four bytes, which pieces cut through
        let text = "é€😀x".repeat(200_000);
        let bytes: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        let (sent_text, sent_bytes) = (text.clone(), bytes.clone());
        let send = tokio::spawn(async move {
            client.send(Message::text(sent_text)).await.unwrap();
            client.send(fragment(sent_bytes[..100_001].to_vec(), Data::Binary, false)).await.unwrap();
            client.send(Message::Ping(vec![1, 2, 3].into())).await.unwrap();
            client.send(fragment(sent_bytes[100_001..].to_vec(), Data::Continue, true)).await.unwrap();
            client.send(Message::text("after")).await.unwrap();
            client
        });
        assert_eq!(server.next().await.unwrap().unwrap(), Message::text(text));
        assert_eq!(server.next().await.unwrap().unwrap(), Message::Ping(vec![1, 2, 3].into()));
        assert_eq!(server.next().await.unwrap().unwrap(), Message::binary(bytes));
        assert_eq!(server.next().await.unwrap().unwrap(), Message::text("after"));
        let frames = server.get_ref();
        assert!(frames.charge.is_none() && frames.deadline.is_none() && frames.held == 0, "nothing is held for a finished message");
        drop(send.await.unwrap());
    }

    #[tokio::test]
    async fn a_new_message_inside_an_unfinished_one_frees_nothing() {
        // a masked text frame that announces 100 KiB and sends `sent` bytes of it
        let text = |sent: usize| {
            let mut bytes = vec![0x01, 0x80 | 127];
            bytes.extend((100u64 << 10).to_be_bytes());
            bytes.extend([0; 4]);
            bytes.resize(bytes.len() + sent, b'a');
            bytes
        };
        let bytes = [text(100 << 10), text(10)].concat();
        let mut frames = Frames::new(&bytes[..], "192.0.2.78".parse().unwrap(), MAX);
        frames.read_to_end(&mut Vec::new()).await.unwrap();
        assert!(frames.charge.is_some() && frames.held > 100 << 10, "{} held", frames.held);
    }

    #[tokio::test]
    async fn a_frame_longer_than_any_message_is_refused_from_its_header() {
        let (client, mut server) = pair().await;
        let mut client = client.into_inner();
        // a text frame that announces 16 MiB and sends none of it
        let mut head = vec![0x81, 0x80 | 127];
        head.extend((16u64 << 20).to_be_bytes());
        head.extend([0; 4]);
        client.write_all(&head).await.unwrap();
        let refused = tokio::time::timeout(Duration::from_secs(5), server.next()).await.expect("an answer to the header");
        assert_eq!(close_for(&refused.unwrap().unwrap_err()).map(|c| c.reason), Some(close::TOO_BIG.reason));
    }

    /// A socket from `ip`, its first ping answered: nothing the client sends later is left unread by a refusal.
    async fn connect(url: &str, ip: &str) -> Client {
        let mut request = url.into_client_request().unwrap();
        request.headers_mut().insert("x-forwarded-for", ip.parse().unwrap());
        let mut ws = tokio_tungstenite::connect_async(request).await.unwrap().0;
        assert!(matches!(ws.next().await, Some(Ok(Message::Ping(_)))));
        ws.flush().await.unwrap();
        ws
    }

    /// Waits until the unfinished messages of `ip` hold `bytes`.
    async fn holds(ip: &str, bytes: usize) {
        let ip: IpAddr = ip.parse().unwrap();
        let reached = async {
            while UNFINISHED.held_by(ip) as usize != bytes {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(3), reached).await.unwrap_or_else(|_| panic!("{} held, not {bytes}", UNFINISHED.held_by(ip)));
    }

    /// The next text the server sends, or the reason it closes with.
    async fn answer(ws: &mut Client) -> String {
        let next = async {
            loop {
                match ws.next().await {
                    Some(Ok(Message::Text(t))) => return t.to_string(),
                    Some(Ok(Message::Close(Some(f)))) => return f.reason.to_string(),
                    Some(Ok(_)) => {}
                    other => panic!("the socket ended without a word: {other:?}"),
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(8), next).await.expect("the server says something")
    }

    #[tokio::test]
    async fn unfinished_messages_hold_an_addresses_share_and_give_it_back() {
        let (_, url) = crate::conn::tests::start().await;
        let (one, other) = ("198.51.100.61", "198.51.100.62");
        let mut full = Vec::new();
        for i in 1..=4 {
            let mut ws = connect(&url, one).await;
            ws.send(fragment(vec![b'a'; 2 << 20], Data::Text, false)).await.unwrap();
            holds(one, i * (2 << 20)).await;
            full.push(ws);
        }
        let mut more = connect(&url, one).await;
        // one byte past what is free: all of it has been read by the time it is refused
        more.send(fragment(vec![b'a'; FREE + 1], Data::Text, false)).await.unwrap();
        assert!(answer(&mut more).await.contains("\"busy\""), "the player is told why");
        assert_eq!(answer(&mut more).await, "busy");
        let mut elsewhere = connect(&url, other).await;
        elsewhere.send(fragment(vec![b'a'; 1 << 20], Data::Text, false)).await.unwrap();
        holds(other, 1 << 20).await;
        // a finished message gives its bytes back and arrives (and is no message the server knows)
        full[0].send(fragment(Vec::new(), Data::Continue, true)).await.unwrap();
        holds(one, 3 * (2 << 20)).await;
        assert!(answer(&mut full[0]).await.contains("bad_message"));
        // and so does a socket that goes away
        drop((full, elsewhere));
        holds(one, 0).await;
        holds(other, 0).await;
    }

    #[tokio::test]
    async fn a_large_message_has_so_long_to_arrive() {
        let (_, url) = crate::conn::tests::start().await;
        let ip = "198.51.100.63";
        let mut small = connect(&url, ip).await;
        small.send(fragment(vec![b'a'; 1024], Data::Text, false)).await.unwrap();
        let mut large = connect(&url, ip).await;
        large.send(fragment(vec![b'a'; 100 * 1024], Data::Text, false)).await.unwrap();
        holds(ip, 100 * 1024).await;
        assert_eq!(answer(&mut large).await, "silent");
        holds(ip, 0).await;
        // a small one costs next to nothing and may take its time
        small.send(fragment(Vec::new(), Data::Continue, true)).await.unwrap();
        assert!(answer(&mut small).await.contains("bad_message"));
    }
}
