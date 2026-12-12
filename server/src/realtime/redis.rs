//! Minimal Redis client for the realtime bus (REALTIME_REDIS_URL): PUBLISH on
//! one connection, SUBSCRIBE on another. Just enough RESP2 for that, so no new
//! dependency. `redis://[user:password@]host[:port][/db]`; TLS (`rediss://`)
//! is not supported: keep Redis on the private network next to the nodes.

use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{
        tcp::{OwnedReadHalf, OwnedWriteHalf},
        TcpStream,
    },
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const IO_TIMEOUT: Duration = Duration::from_secs(5);
/// Largest reply we accept (events are a few KB).
const MAX_BULK: usize = 16 << 20;
const MAX_ARRAY: usize = 1024;

#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub user: Option<String>,
    pub password: Option<String>,
    pub db: Option<u32>,
}

impl Config {
    pub fn parse(url: &str) -> anyhow::Result<Self> {
        let rest = if let Some(r) = url.strip_prefix("redis://") {
            r
        } else if url.starts_with("rediss://") {
            bail!("rediss:// (TLS) is not supported for REALTIME_REDIS_URL; use redis:// on a private network");
        } else {
            bail!("REALTIME_REDIS_URL must start with redis://");
        };
        let (auth, hostpart) = match rest.rsplit_once('@') {
            Some((a, h)) => (Some(a), h),
            None => (None, rest),
        };
        let (hostport, db) = match hostpart.split_once('/') {
            Some((h, "")) => (h, None),
            Some((h, d)) => (h, Some(d.parse::<u32>().context("REALTIME_REDIS_URL: database must be a number")?)),
            None => (hostpart, None),
        };
        let port_of = |p: &str| p.parse::<u16>().context("REALTIME_REDIS_URL: bad port");
        let (host, port) = if let Some(v6) = hostport.strip_prefix('[') {
            // [::1]:6379
            let (h, after) = v6.split_once(']').context("REALTIME_REDIS_URL: bad IPv6 host")?;
            match after.strip_prefix(':') {
                Some(p) => (h, port_of(p)?),
                None if after.is_empty() => (h, 6379),
                None => bail!("REALTIME_REDIS_URL: bad IPv6 host"),
            }
        } else {
            match hostport.rsplit_once(':') {
                Some((h, p)) => (h, port_of(p)?),
                None => (hostport, 6379),
            }
        };
        if host.is_empty() {
            bail!("REALTIME_REDIS_URL: host missing");
        }
        let (user, password) = match auth {
            None => (None, None),
            Some(a) => match a.split_once(':') {
                Some((u, p)) => ((!u.is_empty()).then(|| decode(u)), Some(decode(p))),
                None => (None, Some(decode(a))),
            },
        };
        Ok(Self { host: host.to_string(), port, user, password, db })
    }

    /// For logs: never the password.
    pub fn display(&self) -> String {
        format!("redis://{}:{}", self.host, self.port)
    }
}

/// %XX in user / password (URL encoding).
fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[derive(Debug, PartialEq)]
pub enum Value {
    Simple(String),
    Error(String),
    Int(i64),
    Bulk(Option<Vec<u8>>),
    Array(Option<Vec<Value>>),
}

pub fn encode(args: &[&[u8]]) -> Vec<u8> {
    let mut out = format!("*{}\r\n", args.len()).into_bytes();
    for a in args {
        out.extend_from_slice(format!("${}\r\n", a.len()).as_bytes());
        out.extend_from_slice(a);
        out.extend_from_slice(b"\r\n");
    }
    out
}

pub struct Conn {
    r: BufReader<OwnedReadHalf>,
    w: OwnedWriteHalf,
}

impl Conn {
    pub async fn connect(cfg: &Config) -> anyhow::Result<Self> {
        let s = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((cfg.host.as_str(), cfg.port)))
            .await
            .map_err(|_| anyhow!("connect to {} timed out", cfg.display()))??;
        s.set_nodelay(true)?;
        let (r, w) = s.into_split();
        let mut c = Self { r: BufReader::new(r), w };
        if let Some(p) = &cfg.password {
            let reply = match &cfg.user {
                Some(u) => c.cmd(&[b"AUTH", u.as_bytes(), p.as_bytes()]).await?,
                None => c.cmd(&[b"AUTH", p.as_bytes()]).await?,
            };
            if let Value::Error(e) = reply {
                bail!("redis AUTH failed: {e}");
            }
        }
        if let Some(db) = cfg.db {
            if let Value::Error(e) = c.cmd(&[b"SELECT", db.to_string().as_bytes()]).await? {
                bail!("redis SELECT failed: {e}");
            }
        }
        Ok(c)
    }

    pub async fn send(&mut self, args: &[&[u8]]) -> anyhow::Result<()> {
        tokio::time::timeout(IO_TIMEOUT, self.w.write_all(&encode(args)))
            .await
            .map_err(|_| anyhow!("redis write timed out"))??;
        Ok(())
    }

    /// One command and its reply (not for a subscribed connection).
    pub async fn cmd(&mut self, args: &[&[u8]]) -> anyhow::Result<Value> {
        self.send(args).await?;
        tokio::time::timeout(IO_TIMEOUT, self.read())
            .await
            .map_err(|_| anyhow!("redis reply timed out"))?
    }

    /// Next value from the server (no timeout: callers bound it).
    pub async fn read(&mut self) -> anyhow::Result<Value> {
        read_value(&mut self.r, 0).await
    }
}

async fn read_line<R: AsyncBufReadExt + Unpin>(r: &mut R) -> anyhow::Result<String> {
    let mut line = Vec::new();
    // bounded: a status line is short
    let n = (&mut *r).take(64 * 1024).read_until(b'\n', &mut line).await?;
    if n == 0 {
        bail!("redis connection closed");
    }
    if !line.ends_with(b"\r\n") {
        bail!("redis protocol error: line too long or truncated");
    }
    line.truncate(line.len() - 2);
    Ok(String::from_utf8_lossy(&line).into_owned())
}

fn read_value<'a, R: AsyncBufReadExt + Unpin + Send>(
    r: &'a mut R,
    depth: usize,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = anyhow::Result<Value>> + Send + 'a>> {
    Box::pin(async move {
        if depth > 4 {
            bail!("redis protocol error: nesting too deep");
        }
        let line = read_line(r).await?;
        let (kind, rest) = line.split_at(line.len().min(1));
        Ok(match kind {
            "+" => Value::Simple(rest.to_string()),
            "-" => Value::Error(rest.to_string()),
            ":" => Value::Int(rest.parse().context("redis protocol error: bad integer")?),
            "$" => {
                let n: i64 = rest.parse().context("redis protocol error: bad length")?;
                if n < 0 {
                    return Ok(Value::Bulk(None));
                }
                let n = n as usize;
                if n > MAX_BULK {
                    bail!("redis reply too large ({n} bytes)");
                }
                let mut buf = vec![0u8; n + 2];
                r.read_exact(&mut buf).await?;
                if &buf[n..] != b"\r\n" {
                    bail!("redis protocol error: bulk string not terminated");
                }
                buf.truncate(n);
                Value::Bulk(Some(buf))
            }
            "*" => {
                let n: i64 = rest.parse().context("redis protocol error: bad array length")?;
                if n < 0 {
                    return Ok(Value::Array(None));
                }
                if n as usize > MAX_ARRAY {
                    bail!("redis protocol error: array too long");
                }
                let mut items = Vec::with_capacity(n as usize);
                for _ in 0..n {
                    items.push(read_value(r, depth + 1).await?);
                }
                Value::Array(Some(items))
            }
            _ => bail!("redis protocol error: unexpected reply {line:?}"),
        })
    })
}

/// `["message", channel, payload]` from a subscribed connection.
pub fn as_message(v: Value) -> Option<(String, String)> {
    let Value::Array(Some(items)) = v else { return None };
    let mut it = items.into_iter();
    match (it.next(), it.next(), it.next()) {
        (Some(Value::Bulk(Some(kind))), Some(Value::Bulk(Some(ch))), Some(Value::Bulk(Some(payload)))) if kind == b"message" => {
            Some((String::from_utf8_lossy(&ch).into_owned(), String::from_utf8_lossy(&payload).into_owned()))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_urls() {
        let c = Config::parse("redis://127.0.0.1:6380/2").unwrap();
        assert_eq!((c.host.as_str(), c.port, c.db, c.password.is_none()), ("127.0.0.1", 6380, Some(2), true));
        let c = Config::parse("redis://:s%40cret@redis").unwrap();
        assert_eq!((c.host.as_str(), c.port, c.user, c.password.as_deref()), ("redis", 6379, None, Some("s@cret")));
        let c = Config::parse("redis://app:pw@[::1]:7000").unwrap();
        assert_eq!((c.host.as_str(), c.port, c.user.as_deref()), ("::1", 7000, Some("app")));
        assert!(Config::parse("rediss://x").is_err());
        assert!(Config::parse("http://x").is_err());
        assert!(Config::parse("redis://x:notaport").is_err());
        assert!(!Config::parse("redis://:pw@h").unwrap().display().contains("pw"));
    }

    #[test]
    fn encodes_commands() {
        assert_eq!(encode(&[b"PUBLISH", b"ch", b"hi"]), b"*3\r\n$7\r\nPUBLISH\r\n$2\r\nch\r\n$2\r\nhi\r\n".to_vec());
    }

    #[tokio::test]
    async fn reads_replies() {
        let data: &[u8] = b"+OK\r\n:3\r\n$-1\r\n*3\r\n$7\r\nmessage\r\n$2\r\nch\r\n$5\r\nhe\r\nl\r\n-ERR no\r\n";
        let mut r = BufReader::new(data);
        assert_eq!(read_value(&mut r, 0).await.unwrap(), Value::Simple("OK".into()));
        assert_eq!(read_value(&mut r, 0).await.unwrap(), Value::Int(3));
        assert_eq!(read_value(&mut r, 0).await.unwrap(), Value::Bulk(None));
        let m = as_message(read_value(&mut r, 0).await.unwrap()).unwrap();
        assert_eq!(m, ("ch".to_string(), "he\r\nl".to_string())); // binary-safe payload
        assert_eq!(read_value(&mut r, 0).await.unwrap(), Value::Error("ERR no".into()));
        assert!(read_value(&mut r, 0).await.is_err()); // closed
    }

    #[tokio::test]
    async fn rejects_bad_input() {
        for bad in [&b"$99999999999\r\n"[..], b"*5000\r\n", b"?x\r\n", b"$3\r\nabcde"] {
            let mut r = BufReader::new(bad);
            assert!(read_value(&mut r, 0).await.is_err(), "{:?}", String::from_utf8_lossy(bad));
        }
    }
}
