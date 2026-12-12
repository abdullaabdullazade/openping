//! Antivirus: every upload is streamed to ClamAV (clamd, INSTREAM) before it
//! is stored. CLAMAV_ADDR=host:3310 turns it on; CLAMAV_REQUIRED=true rejects
//! uploads while the scanner is down (fail closed - right for a regulated org).
//!
//! Scale-out: CLAMAV_ADDR takes a comma-separated list (clamd-1:3310,clamd-2:3310).
//! Scans go round-robin; a scanner that can't be reached is skipped for
//! CLAMAV_BACKOFF_SECS (default 15) and the scan moves on to the next one.
//! Only when every scanner fails is the scan an error (and, with
//! CLAMAV_REQUIRED=true, the upload refused). A virus or a clamd error reply
//! (e.g. "size limit exceeded") is an answer, not an outage: no failover.
//! clamd's StreamMaxLength must be at least the upload limit (UPLOAD_MAX_MB).

use std::{
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

#[derive(Clone, Debug)]
pub struct AvConfig {
    pub addrs: Vec<String>,
    pub required: bool,
    backoff: Duration,
    pool: Arc<Pool>,
}

#[derive(Debug)]
struct Pool {
    next: AtomicUsize,
    /// per scanner: skipped until this time after a failure
    down_until: Mutex<Vec<Option<Instant>>>,
}

#[derive(Debug, PartialEq)]
pub enum Verdict {
    Clean,
    Infected(String),
}

/// What to scan: bytes in memory or a file on disk (read in chunks; can be
/// re-read when a scanner fails half way).
#[derive(Clone, Copy)]
pub enum Source<'a> {
    Bytes(&'a [u8]),
    File(&'a Path, u64),
}

impl Source<'_> {
    fn len(&self) -> u64 {
        match self {
            Source::Bytes(b) => b.len() as u64,
            Source::File(_, n) => *n,
        }
    }
}

/// Why a scan failed.
#[derive(Debug)]
enum Failure {
    /// scanner unreachable / connection broke: try another one
    Down(anyhow::Error),
    /// the scanner answered with an error: same answer elsewhere
    Reply(anyhow::Error),
    /// our own file couldn't be read: not the scanner's fault (no failover,
    /// no backoff)
    Local(anyhow::Error),
}

/// Reading the file being scanned failed (wrapped so it isn't taken for a
/// scanner outage).
#[derive(Debug)]
struct LocalRead(std::io::Error);

impl std::fmt::Display for LocalRead {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "reading the file to scan: {}", self.0)
    }
}

impl std::error::Error for LocalRead {}

impl AvConfig {
    pub fn from_env() -> Option<Self> {
        let raw = std::env::var("CLAMAV_ADDR").ok().filter(|a| !a.trim().is_empty())?;
        let backoff = std::env::var("CLAMAV_BACKOFF_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(15);
        Some(Self::new(&raw, std::env::var("CLAMAV_REQUIRED").is_ok_and(|v| v == "true"), Duration::from_secs(backoff)))
    }

    pub fn new(list: &str, required: bool, backoff: Duration) -> Self {
        let addrs: Vec<String> = list.split(',').map(|a| a.trim().to_string()).filter(|a| !a.is_empty()).collect();
        let pool = Pool { next: AtomicUsize::new(0), down_until: Mutex::new(vec![None; addrs.len()]) };
        AvConfig { addrs, required, backoff, pool: Arc::new(pool) }
    }

    pub fn describe(&self) -> String {
        self.addrs.join(", ")
    }

    /// Scan with the next healthy scanner, failing over to the others.
    /// Err = no scanner could give an answer.
    pub async fn scan(&self, src: Source<'_>) -> anyhow::Result<Verdict> {
        let start = self.pool.next.fetch_add(1, Ordering::Relaxed);
        let order = {
            let down = self.pool.down_until.lock().unwrap();
            pick_order(self.addrs.len(), start, &down, Instant::now())
        };
        let mut last = anyhow::anyhow!("no antivirus scanner configured");
        for i in order {
            let addr = &self.addrs[i];
            match scan_one(addr, src).await {
                Ok(v) => {
                    self.pool.down_until.lock().unwrap()[i] = None;
                    return Ok(v);
                }
                Err(Failure::Reply(e)) => return Err(e.context(format!("clamd {addr}"))),
                Err(Failure::Local(e)) => return Err(e),
                Err(Failure::Down(e)) => {
                    tracing::warn!("antivirus scanner {addr} failed, trying the next one: {e:#}");
                    self.pool.down_until.lock().unwrap()[i] = Some(Instant::now() + self.backoff);
                    last = e.context(format!("clamd {addr}"));
                }
            }
        }
        Err(last)
    }

    pub async fn scan_bytes(&self, data: &[u8]) -> anyhow::Result<Verdict> {
        self.scan(Source::Bytes(data)).await
    }
}

/// Order to try scanners in: round-robin from `start`, healthy ones first,
/// then the ones in backoff (soonest back first) as a last resort - so a
/// recovered scanner is found even before its backoff ends.
fn pick_order(n: usize, start: usize, down_until: &[Option<Instant>], now: Instant) -> Vec<usize> {
    if n == 0 {
        return Vec::new();
    }
    let rotation: Vec<usize> = (0..n).map(|k| (start + k) % n).collect();
    let is_down = |i: usize| down_until.get(i).copied().flatten().is_some_and(|t| t > now);
    let mut healthy: Vec<usize> = rotation.iter().copied().filter(|&i| !is_down(i)).collect();
    let mut resting: Vec<usize> = rotation.iter().copied().filter(|&i| is_down(i)).collect();
    resting.sort_by_key(|&i| down_until[i]);
    healthy.append(&mut resting);
    healthy
}

const CHUNK: usize = 64 * 1024;

/// One INSTREAM session with one scanner. The reply is read while the file
/// is being sent: clamd answers early (and stops reading) when the stream
/// goes over its StreamMaxLength, which would otherwise stall the sender.
async fn scan_one(addr: &str, src: Source<'_>) -> Result<Verdict, Failure> {
    let s = match tokio::time::timeout(Duration::from_secs(3), TcpStream::connect(addr)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return Err(Failure::Down(e.into())),
        Err(_) => return Err(Failure::Down(anyhow::anyhow!("connect timed out"))),
    };
    // a minute, plus time to move big files (~4 MB/s at worst)
    let limit = Duration::from_secs(60 + src.len() / (4 * 1024 * 1024));
    let (mut rd, mut wr) = s.into_split();
    let session = async {
        let reader = read_reply(&mut rd);
        tokio::pin!(reader);
        let sending = send(&mut wr, src);
        tokio::pin!(sending);
        tokio::select! {
            sent = &mut sending => match sent {
                Ok(()) => (Ok(()), Some((&mut reader).await)),
                // the connection broke: there may still be a reply explaining why
                Err(e) => (Err(e), tokio::time::timeout(Duration::from_secs(2), &mut reader).await.ok()),
            },
            reply = &mut reader => (Err(anyhow::anyhow!("clamd answered before the stream ended")), Some(reply)),
        }
    };
    let (sent, reply) = match tokio::time::timeout(limit, session).await {
        Ok(r) => r,
        Err(_) => return Err(Failure::Down(anyhow::anyhow!("scan timed out"))),
    };
    let text = match reply {
        Some(Ok(b)) => String::from_utf8_lossy(&b).to_string(),
        Some(Err(e)) if sent.is_ok() => return Err(Failure::Down(e.into())),
        _ => String::new(),
    };
    let answered = !text.trim_matches(['\0', ' ', '\n']).is_empty();
    match sent {
        Ok(()) if answered => parse(&text).map_err(Failure::Reply),
        Ok(()) => Err(Failure::Down(anyhow::anyhow!("clamd closed the connection without an answer"))),
        Err(e) if e.is::<LocalRead>() => Err(Failure::Local(e)),
        // an early answer is an answer (typically "INSTREAM size limit exceeded")
        Err(_) if answered => match parse(&text) {
            Ok(v) => Ok(v),
            Err(e) => Err(Failure::Reply(e)),
        },
        Err(e) => Err(Failure::Down(e)),
    }
}

/// clamd's reply: up to the NUL that ends it ('z' commands) or the end of
/// the connection.
async fn read_reply<R: tokio::io::AsyncRead + Unpin>(r: &mut R) -> std::io::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut buf = [0u8; 512];
    loop {
        let n = r.read(&mut buf).await?;
        if n == 0 {
            return Ok(out);
        }
        out.extend_from_slice(&buf[..n]);
        if out.contains(&0) || out.len() > 64 * 1024 {
            return Ok(out);
        }
    }
}

async fn send<W: tokio::io::AsyncWrite + Unpin>(s: &mut W, src: Source<'_>) -> anyhow::Result<()> {
    s.write_all(b"zINSTREAM\0").await?;
    match src {
        Source::Bytes(data) => {
            for chunk in data.chunks(CHUNK) {
                s.write_all(&(chunk.len() as u32).to_be_bytes()).await?;
                s.write_all(chunk).await?;
            }
        }
        Source::File(path, len) => {
            let mut f = tokio::fs::File::open(path).await.map_err(LocalRead)?.take(len);
            let mut buf = vec![0u8; CHUNK];
            loop {
                let n = f.read(&mut buf).await.map_err(LocalRead)?;
                if n == 0 {
                    break;
                }
                s.write_all(&(n as u32).to_be_bytes()).await?;
                s.write_all(&buf[..n]).await?;
            }
        }
    }
    s.write_all(&0u32.to_be_bytes()).await?;
    Ok(())
}

/// "stream: OK" / "stream: Eicar-Signature FOUND" / "... ERROR"
fn parse(reply: &str) -> anyhow::Result<Verdict> {
    let r = reply.trim_end_matches('\0').trim();
    let body = r.strip_prefix("stream:").unwrap_or(r).trim();
    if body == "OK" {
        Ok(Verdict::Clean)
    } else if let Some(name) = body.strip_suffix("FOUND") {
        Ok(Verdict::Infected(name.trim().to_string()))
    } else {
        anyhow::bail!("clamd: {r}")
    }
}

/// Did the scan fail because the file is over clamd's StreamMaxLength?
pub fn is_size_limit(e: &anyhow::Error) -> bool {
    format!("{e:#}").contains("size limit exceeded")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn replies() {
        assert_eq!(parse("stream: OK\0").unwrap(), Verdict::Clean);
        assert_eq!(parse("stream: Win.Test.EICAR_HDB-1 FOUND\0").unwrap(), Verdict::Infected("Win.Test.EICAR_HDB-1".into()));
        assert!(parse("INSTREAM size limit exceeded. ERROR\0").is_err());
    }

    #[test]
    fn list_parsing() {
        let a = AvConfig::new(" a:3310, b:3310 ,,c:3310", true, Duration::from_secs(5));
        assert_eq!(a.addrs, vec!["a:3310", "b:3310", "c:3310"]);
        assert_eq!(a.describe(), "a:3310, b:3310, c:3310");
    }

    #[test]
    fn round_robin_and_backoff() {
        let now = Instant::now();
        let none = vec![None; 3];
        // plain rotation
        assert_eq!(pick_order(3, 0, &none, now), vec![0, 1, 2]);
        assert_eq!(pick_order(3, 1, &none, now), vec![1, 2, 0]);
        assert_eq!(pick_order(3, 5, &none, now), vec![2, 0, 1]);
        // scanner 1 in backoff: skipped, but still tried last
        let down = vec![None, Some(now + Duration::from_secs(10)), None];
        assert_eq!(pick_order(3, 1, &down, now), vec![2, 0, 1]);
        assert_eq!(pick_order(3, 0, &down, now), vec![0, 2, 1]);
        // backoff over: back in the rotation
        let expired = vec![None, Some(now - Duration::from_secs(1)), None];
        assert_eq!(pick_order(3, 1, &expired, now), vec![1, 2, 0]);
        // all down: soonest back first
        let all = vec![Some(now + Duration::from_secs(9)), Some(now + Duration::from_secs(3)), Some(now + Duration::from_secs(6))];
        assert_eq!(pick_order(3, 0, &all, now), vec![1, 2, 0]);
        assert!(pick_order(0, 0, &[], now).is_empty());
    }

    /// A fake clamd answering every INSTREAM with `reply`; counts sessions.
    async fn fake_clamd(reply: &'static str) -> (String, Arc<AtomicUsize>) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap().to_string();
        let hits = Arc::new(AtomicUsize::new(0));
        let h = hits.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = l.accept().await else { return };
                h.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut cmd = [0u8; 10];
                    if s.read_exact(&mut cmd).await.is_err() {
                        return;
                    }
                    loop {
                        let mut len = [0u8; 4];
                        if s.read_exact(&mut len).await.is_err() {
                            return;
                        }
                        let n = u32::from_be_bytes(len) as usize;
                        if n == 0 {
                            break;
                        }
                        let mut buf = vec![0u8; n];
                        if s.read_exact(&mut buf).await.is_err() {
                            return;
                        }
                    }
                    let _ = s.write_all(reply.as_bytes()).await;
                });
            }
        });
        (addr, hits)
    }

    /// An address nothing listens on.
    async fn dead_addr() -> String {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a = l.local_addr().unwrap().to_string();
        drop(l);
        a
    }

    #[tokio::test]
    async fn failover_and_backoff() {
        let dead = dead_addr().await;
        let (ok, hits) = fake_clamd("stream: OK\0").await;
        let av = AvConfig::new(&format!("{dead},{ok}"), true, Duration::from_secs(60));
        // every scan succeeds through the live scanner
        for _ in 0..4 {
            assert_eq!(av.scan_bytes(b"hello").await.unwrap(), Verdict::Clean);
        }
        assert_eq!(hits.load(Ordering::SeqCst), 4);
        // the dead one is in backoff now
        assert!(av.pool.down_until.lock().unwrap()[0].is_some());
        assert!(av.pool.down_until.lock().unwrap()[1].is_none());
        // a file source works too (re-read per attempt)
        let p = std::env::temp_dir().join(format!("os-av-test-{}", crate::util::new_id()));
        tokio::fs::write(&p, vec![7u8; 200_000]).await.unwrap();
        assert_eq!(av.scan(Source::File(&p, 200_000)).await.unwrap(), Verdict::Clean);
        let _ = tokio::fs::remove_file(&p).await;
    }

    /// A file we can't read is our problem, not the scanner's.
    #[tokio::test]
    async fn unreadable_file_is_not_an_outage() {
        let (ok, hits) = fake_clamd("stream: OK\0").await;
        let av = AvConfig::new(&ok, true, Duration::from_secs(60));
        let missing = std::env::temp_dir().join(format!("os-av-missing-{}", crate::util::new_id()));
        let e = av.scan(Source::File(&missing, 10)).await.unwrap_err();
        assert!(format!("{e:#}").contains("reading the file to scan"), "{e:#}");
        assert!(av.pool.down_until.lock().unwrap()[0].is_none());
        // the scanner is still used for the next scan
        assert_eq!(av.scan_bytes(b"x").await.unwrap(), Verdict::Clean);
        assert!(hits.load(Ordering::SeqCst) >= 1);
    }

    /// clamd over its StreamMaxLength: answers, stops reading, keeps the
    /// connection open. The scan must return that answer, not stall.
    #[tokio::test]
    async fn early_size_limit_reply_does_not_stall() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = vec![0u8; 256 * 1024];
            let _ = s.read_exact(&mut buf).await;
            s.write_all(b"INSTREAM size limit exceeded. ERROR\0").await.unwrap();
            // hold the socket without reading
            tokio::time::sleep(Duration::from_secs(120)).await;
            drop(s);
        });
        let av = AvConfig::new(&addr, true, Duration::from_secs(60));
        let big = vec![1u8; 64 * 1024 * 1024];
        let t = Instant::now();
        let e = av.scan_bytes(&big).await.unwrap_err();
        assert!(is_size_limit(&e), "{e:#}");
        assert!(t.elapsed() < Duration::from_secs(10), "took {:?}", t.elapsed());
        assert!(av.pool.down_until.lock().unwrap()[0].is_none(), "an answer is not an outage");
    }

    #[tokio::test]
    async fn all_down_is_an_error_and_replies_dont_fail_over() {
        let (d1, d2) = (dead_addr().await, dead_addr().await);
        let av = AvConfig::new(&format!("{d1},{d2}"), true, Duration::from_secs(60));
        assert!(av.scan_bytes(b"x").await.is_err());
        // a virus is an answer: the first scanner's verdict stands
        let (bad, bad_hits) = fake_clamd("stream: Eicar-Test-Signature FOUND\0").await;
        let (good, good_hits) = fake_clamd("stream: OK\0").await;
        let av = AvConfig::new(&format!("{bad},{good}"), true, Duration::from_secs(60));
        assert_eq!(av.scan_bytes(b"x").await.unwrap(), Verdict::Infected("Eicar-Test-Signature".into()));
        // round-robin: the next scan starts at the other scanner
        assert_eq!(av.scan_bytes(b"x").await.unwrap(), Verdict::Clean);
        assert_eq!((bad_hits.load(Ordering::SeqCst), good_hits.load(Ordering::SeqCst)), (1, 1));
        // an error reply is not an outage: no failover, no backoff
        let (lim, _) = fake_clamd("INSTREAM size limit exceeded. ERROR\0").await;
        let (good2, good2_hits) = fake_clamd("stream: OK\0").await;
        let av = AvConfig::new(&format!("{lim},{good2}"), true, Duration::from_secs(60));
        let e = av.scan_bytes(b"x").await.unwrap_err();
        assert!(is_size_limit(&e), "{e:#}");
        assert_eq!(good2_hits.load(Ordering::SeqCst), 0);
        assert!(av.pool.down_until.lock().unwrap()[0].is_none());
    }
}
